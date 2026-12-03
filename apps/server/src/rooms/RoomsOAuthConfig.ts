const providers = {
  github: [
    "https://github.com/login/oauth/authorize",
    "https://github.com/login/oauth/access_token",
    "https://api.github.com/user",
    "read:user user:email",
  ],
  google: [
    "https://accounts.google.com/o/oauth2/v2/auth",
    "https://oauth2.googleapis.com/token",
    "https://openidconnect.googleapis.com/v1/userinfo",
    "openid email profile",
  ],
} as const;
export const oauthConfig = (name: string) => {
  if (name !== "github" && name !== "google") return undefined;
  const prefix = "T3_ROOMS_" + name.toUpperCase();
  const id = process.env[prefix + "_CLIENT_ID"];
  const secret = process.env[prefix + "_CLIENT_SECRET"];
  return id && secret ? { id, secret, name, endpoints: providers[name] } : undefined;
};
export const configuredProviders = () => Object.keys(providers).filter((name) => oauthConfig(name));
export const localClaimsEnabled = () =>
  !configuredProviders().length &&
  (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test");
