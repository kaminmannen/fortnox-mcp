import { Response } from "express";
import * as jose from "jose";
import crypto from "crypto";
import {
  OAuthServerProvider,
  AuthorizationParams,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  OAuthClientInformationFull,
  OAuthTokens,
  OAuthTokenRevocationRequest,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { ITokenStorage } from "./storage/types.js";
import { DatabaseTokenProvider } from "./databaseProvider.js";
import { FORTNOX_SCOPES } from "./credentials.js";
import { IStateStore, getStateStoreFromEnv } from "./storage/stateStore.js";

// JWT configuration
const JWT_ALGORITHM = "HS256";
const ACCESS_TOKEN_EXPIRES_IN = 3600; // 1 hour
const REFRESH_TOKEN_EXPIRES_IN = 90 * 24 * 3600; // 90 days
const PENDING_AUTH_TTL = 10 * 60; // 10 minutes
const AUTH_CODE_TTL = 5 * 60; // 5 minutes

// Links MCP <-> Fortnox OAuth
interface PendingAuthorization {
  mcpClient: OAuthClientInformationFull;
  mcpParams: AuthorizationParams;
  codeChallenge: string;
  createdAt: number;
}

interface IssuedCode {
  userId: string;
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  scopes: string[];
  createdAt: number;
}

/**
 * MCP OAuth provider that proxies authentication to Fortnox
 *
 * Flow:
 * 1. Claude calls /authorize on this server
 * 2. We redirect to Fortnox OAuth
 * 3. User authorizes in Fortnox
 * 4. Fortnox redirects to our /oauth/fortnox/callback
 * 5. We store Fortnox tokens and redirect back to Claude with our auth code
 * 6. Claude exchanges our auth code for our JWT access token
 * 7. Claude uses our JWT for /mcp requests
 * 8. We verify JWT and use stored Fortnox tokens for API calls
 */
export class FortnoxProxyOAuthProvider implements OAuthServerProvider {
  private jwtSecret: Uint8Array;
  private serverUrl: string;
  private tokenProvider: DatabaseTokenProvider;
  private _clientsStore: PersistentClientsStore;

  // Shared state store (Redis in production) so the OAuth flow works when
  // successive requests hit different serverless instances.
  private state: IStateStore;

  // Skip local PKCE validation since we handle it ourselves
  skipLocalPkceValidation = false;

  constructor(
    jwtSecret: string,
    serverUrl: string,
    tokenStorage: ITokenStorage,
    stateStore: IStateStore = getStateStoreFromEnv()
  ) {
    this.jwtSecret = new TextEncoder().encode(jwtSecret);
    this.serverUrl = serverUrl;
    this.tokenProvider = new DatabaseTokenProvider(tokenStorage);
    this.state = stateStore;
    this._clientsStore = new PersistentClientsStore(stateStore);
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return this._clientsStore;
  }

  getTokenProvider(): DatabaseTokenProvider {
    return this.tokenProvider;
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response
  ): Promise<void> {
    // Generate state to link MCP request to Fortnox OAuth
    const oauthState = crypto.randomUUID();

    // Store pending authorization
    const pendingAuth: PendingAuthorization = {
      mcpClient: client,
      mcpParams: params,
      codeChallenge: params.codeChallenge,
      createdAt: Date.now(),
    };
    await this.state.set(`pending:${oauthState}`, pendingAuth, PENDING_AUTH_TTL);

    // Redirect to Fortnox OAuth
    const fortnoxAuthUrl = this.tokenProvider.getAuthorizationUrl(
      `${this.serverUrl}/oauth/fortnox/callback`,
      FORTNOX_SCOPES,
      oauthState
    );

    res.redirect(fortnoxAuthUrl);
  }

  async handleFortnoxCallback(
    code: string,
    state: string
  ): Promise<{ redirectUri: string; code: string; state?: string }> {
    // Look up pending authorization
    const pending = await this.state.get<PendingAuthorization>(`pending:${state}`);
    if (!pending) {
      throw new Error("Invalid or expired OAuth state");
    }

    // Remove from pending (one-time use)
    await this.state.delete(`pending:${state}`);

    // Exchange Fortnox code for tokens
    // Generate a unique user ID based on client ID and a random component
    const userId = `${pending.mcpClient.client_id}:${crypto.randomUUID()}`;

    await this.tokenProvider.exchangeAuthorizationCode(
      code,
      `${this.serverUrl}/oauth/fortnox/callback`,
      userId
    );

    // Issue our own authorization code
    const mcpAuthCode = crypto.randomUUID();
    const issuedCode: IssuedCode = {
      userId,
      clientId: pending.mcpClient.client_id,
      codeChallenge: pending.codeChallenge,
      redirectUri: pending.mcpParams.redirectUri,
      scopes: pending.mcpParams.scopes || [],
      createdAt: Date.now(),
    };
    await this.state.set(`code:${mcpAuthCode}`, issuedCode, AUTH_CODE_TTL);

    return {
      redirectUri: pending.mcpParams.redirectUri,
      code: mcpAuthCode,
      state: pending.mcpParams.state,
    };
  }

  async challengeForAuthorizationCode(
    _client: OAuthClientInformationFull,
    authorizationCode: string
  ): Promise<string> {
    const issued = await this.state.get<IssuedCode>(`code:${authorizationCode}`);
    if (!issued) {
      throw new Error("Invalid authorization code");
    }
    return issued.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    _redirectUri?: string,
    _resource?: URL
  ): Promise<OAuthTokens> {
    const issued = await this.state.get<IssuedCode>(`code:${authorizationCode}`);
    if (!issued) {
      throw new Error("Invalid authorization code");
    }

    // Verify client
    if (issued.clientId !== client.client_id) {
      throw new Error("Client mismatch");
    }

    // Remove used code
    await this.state.delete(`code:${authorizationCode}`);

    // Check if code is expired (5 minutes)
    if (Date.now() - issued.createdAt > 5 * 60 * 1000) {
      throw new Error("Authorization code expired");
    }

    // Issue JWT tokens
    return this.issueTokens(issued.userId, issued.clientId, issued.scopes);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    _resource?: URL
  ): Promise<OAuthTokens> {
    // Verify refresh token
    const payload = await this.verifyToken(refreshToken, "refresh");

    if (payload.clientId !== client.client_id) {
      throw new Error("Client mismatch");
    }

    // Check if revoked
    if (await this.isRevoked(refreshToken)) {
      throw new Error("Token has been revoked");
    }

    // Issue new tokens
    return this.issueTokens(
      payload.userId,
      payload.clientId,
      scopes || payload.scopes
    );
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    // Check if revoked
    if (await this.isRevoked(token)) {
      throw new Error("Token has been revoked");
    }

    const payload = await this.verifyToken(token, "access");

    return {
      token,
      clientId: payload.clientId,
      scopes: payload.scopes,
      expiresAt: payload.exp,
      extra: {
        userId: payload.userId,
      },
    };
  }

  async revokeToken(
    _client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest
  ): Promise<void> {
    await this.state.set(`revoked:${hashToken(request.token)}`, true, REFRESH_TOKEN_EXPIRES_IN);
  }

  private async isRevoked(token: string): Promise<boolean> {
    return (await this.state.get<boolean>(`revoked:${hashToken(token)}`)) === true;
  }

  private async issueTokens(
    userId: string,
    clientId: string,
    scopes: string[]
  ): Promise<OAuthTokens> {
    const now = Math.floor(Date.now() / 1000);

    // Create access token
    const accessToken = await new jose.SignJWT({
      userId,
      clientId,
      scopes,
      type: "access",
    })
      .setProtectedHeader({ alg: JWT_ALGORITHM })
      .setIssuedAt()
      .setExpirationTime(now + ACCESS_TOKEN_EXPIRES_IN)
      .setIssuer(this.serverUrl)
      .sign(this.jwtSecret);

    // Create refresh token
    const refreshToken = await new jose.SignJWT({
      userId,
      clientId,
      scopes,
      type: "refresh",
    })
      .setProtectedHeader({ alg: JWT_ALGORITHM })
      .setIssuedAt()
      .setExpirationTime(now + REFRESH_TOKEN_EXPIRES_IN)
      .setIssuer(this.serverUrl)
      .sign(this.jwtSecret);

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_EXPIRES_IN,
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }

  private async verifyToken(
    token: string,
    expectedType: "access" | "refresh"
  ): Promise<{
    userId: string;
    clientId: string;
    scopes: string[];
    exp: number;
  }> {
    try {
      const { payload } = await jose.jwtVerify(token, this.jwtSecret, {
        issuer: this.serverUrl,
      });

      if (payload.type !== expectedType) {
        throw new Error(`Expected ${expectedType} token`);
      }

      return {
        userId: payload.userId as string,
        clientId: payload.clientId as string,
        scopes: payload.scopes as string[],
        exp: payload.exp as number,
      };
    } catch (error) {
      if (error instanceof jose.errors.JWTExpired) {
        throw new Error("Token expired");
      }
      throw new Error("Invalid token");
    }
  }
}

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Dynamic client registration store, persisted in the shared state store
class PersistentClientsStore implements OAuthRegisteredClientsStore {
  constructor(private state: IStateStore) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    return (await this.state.get<OAuthClientInformationFull>(`client:${clientId}`)) ?? undefined;
  }

  async registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">
  ): Promise<OAuthClientInformationFull> {
    const clientId = `client_${crypto.randomUUID()}`;
    const fullClient: OAuthClientInformationFull = {
      ...client,
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };

    await this.state.set(`client:${clientId}`, fullClient);
    return fullClient;
  }
}

export function getUserIdFromAuth(auth: AuthInfo): string | undefined {
  return auth.extra?.userId as string | undefined;
}
