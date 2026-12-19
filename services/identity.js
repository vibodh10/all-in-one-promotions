// Only a caller that has verified the JWT signature may use these claims.
export function canonicalShop(value) {
    return typeof value === "string" &&
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(value)
        ? value : null;
}

export function verifiedIdentity(claims, clientId, hint, now = Date.now()) {
    const origin = claims?.dest;
    const shop = typeof origin === "string" && origin.startsWith("https://")
        ? canonicalShop(origin.slice(8)) : null;
    if (!shop || !clientId || claims.aud !== clientId || claims.iss !== origin + "/admin" ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= now / 1000 ||
        !Number.isSafeInteger(claims.nbf) || claims.nbf > now / 1000 ||
        !Number.isSafeInteger(claims.iat) || claims.iat > now / 1000 || claims.iat > claims.exp ||
        (hint !== undefined && hint !== shop)) return null;
    return { shop, issuedAt: claims.iat * 1000 };
}

export class OnboardingError extends Error {
    constructor(code, status, retryAfter = 0) {
        super(code);
        this.code = code;
        this.status = status;
        this.retryAfter = retryAfter;
    }
}

export const pending = (seconds = 1) => new OnboardingError("ONBOARDING_PENDING", 202, seconds);
export const conflict = () => new OnboardingError("INSTALLATION_CONFLICT", 409);
export const unavailable = () => new OnboardingError("ONBOARDING_UNAVAILABLE", 503, 2);
