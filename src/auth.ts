import { createHash, timingSafeEqual } from 'crypto';
import type { IncomingMessage } from 'http';

import type { SensorAuthConfig } from './config.ts';

function secureCompare(expected: string, actual: string): boolean {
    const expectedDigest = createHash('sha256').update(expected).digest();
    const actualDigest = createHash('sha256').update(actual).digest();
    return timingSafeEqual(expectedDigest, actualDigest);
}

const AUTHORIZATION_SCHEMES = {
    bearer: /^bearer\s+(.*)$/is,
    basic: /^basic\s+(.*)$/is,
} as const satisfies Partial<Record<SensorAuthConfig['mode'], RegExp>>;

function getAuthorizationCredentials(
    request: IncomingMessage,
    scheme: keyof typeof AUTHORIZATION_SCHEMES,
): string | undefined {
    return AUTHORIZATION_SCHEMES[scheme].exec(request.headers.authorization ?? '')?.[1];
}

function validateBearerAuth(request: IncomingMessage, token: string): boolean {
    const providedToken = getAuthorizationCredentials(request, 'bearer');
    return providedToken !== undefined && secureCompare(token, providedToken);
}

function validateBasicAuth(request: IncomingMessage, username: string, password: string): boolean {
    const encoded = getAuthorizationCredentials(request, 'basic');
    if (encoded === undefined) {
        return false;
    }

    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const separatorIndex = decoded.indexOf(':');
    if (separatorIndex === -1) {
        return false;
    }

    const usernameMatch = secureCompare(username, decoded.slice(0, separatorIndex));
    const passwordMatch = secureCompare(password, decoded.slice(separatorIndex + 1));
    return usernameMatch && passwordMatch;
}

function validateHeaderAuth(request: IncomingMessage, headerName: string, headerValue: string): boolean {
    const headerKey = headerName.toLowerCase();
    const raw = request.headers[headerKey];

    if (typeof raw === 'string') {
        return secureCompare(headerValue, raw);
    }

    if (Array.isArray(raw) && raw.length > 0) {
        return secureCompare(headerValue, raw[0] ?? '');
    }

    return false;
}

export function getAuthStatusMessage(auth: SensorAuthConfig | undefined): string {
    if (!auth) {
        return 'disabled';
    }

    switch (auth.mode) {
        case 'bearer':
            return 'bearer';
        case 'basic':
            return 'basic';
        case 'header':
            return `header (${auth.header_name})`;
    }
}

export function validateInboundAuth(request: IncomingMessage, auth: SensorAuthConfig): boolean {
    switch (auth.mode) {
        case 'bearer':
            return validateBearerAuth(request, auth.token);
        case 'basic':
            return validateBasicAuth(request, auth.username, auth.password);
        case 'header':
            return validateHeaderAuth(request, auth.header_name, auth.header_value);
    }
}
