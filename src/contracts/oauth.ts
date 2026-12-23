import type { AuthorizationServerMetadata, OAuthTokens, OAuthClientInformationMixed, OAuthClientMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
type RequestOptions = {
    fetchFn: (url: string | URL, init?: RequestInit) => Promise<Response>;
};
type ClientOptions = {
    metadata?: AuthorizationServerMetadata;
    clientInformation: OAuthClientInformationMixed;
    resource: string;
};
export interface OAuthProtocol {
    discoverOAuthServerInfo(url: string, options: RequestOptions & {
        resourceMetadataUrl?: URL;
    }): Promise<{
        authorizationServerUrl: string;
        authorizationServerMetadata?: AuthorizationServerMetadata;
    }>;
    discoverAuthorizationServerMetadata(url: string, options: RequestOptions): Promise<AuthorizationServerMetadata | undefined>;
    registerClient(issuer: string, options: RequestOptions & {
        metadata: AuthorizationServerMetadata;
        clientMetadata: OAuthClientMetadata;
    }): Promise<OAuthClientInformationMixed>;
    startAuthorization(issuer: string, options: ClientOptions & {
        redirectUrl: string;
        state: string;
        scope?: string;
    }): Promise<{
        authorizationUrl: URL;
        codeVerifier: string;
    }>;
    exchangeAuthorization(issuer: string, options: ClientOptions & RequestOptions & {
        authorizationCode: string;
        codeVerifier: string;
        redirectUri: string;
    }): Promise<OAuthTokens>;
    refreshAuthorization(issuer: string, options: ClientOptions & RequestOptions & {
        refreshToken: string;
    }): Promise<OAuthTokens>;
}
