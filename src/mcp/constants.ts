/** MCP のパス。OAuth のエンドポイントも `/_mcp` の下に置き、サイトの Worker に横取りさせない */
export const MCP_PATH = "/_mcp";
export const OAUTH_BASE_PATH = `${MCP_PATH}/oauth`;
export const OAUTH_AUTHORIZE_PATH = `${OAUTH_BASE_PATH}/authorize`;
export const OAUTH_TOKEN_PATH = `${OAUTH_BASE_PATH}/token`;
export const OAUTH_REGISTER_PATH = `${OAUTH_BASE_PATH}/register`;

/** RFC 9728。守るリソースが `/_mcp` なので、対応するパス付きの場所だけを受ける */
export const PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/_mcp";
/** RFC 8414。issuer が `/_mcp/oauth` なので、パスを挟んだ場所だけを受ける（ルートの Worker の OAuth とぶつけない） */
export const AUTHORIZATION_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server/_mcp/oauth";
export const OPENID_CONFIGURATION_PATH = `${OAUTH_BASE_PATH}/.well-known/openid-configuration`;

export const isOAuthMetadataPath = (pathname: string): boolean =>
  pathname === PROTECTED_RESOURCE_METADATA_PATH || pathname === AUTHORIZATION_SERVER_METADATA_PATH || pathname === OPENID_CONFIGURATION_PATH;

export const isOAuthEndpointPath = (pathname: string): boolean => pathname === OAUTH_BASE_PATH || pathname.startsWith(`${OAUTH_BASE_PATH}/`);
