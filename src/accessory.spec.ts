import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as Http from 'http';
import { setImmediate } from 'timers';
import { type API, type Logging, type PlatformAccessory } from 'homebridge';

import {
    HttpMotionSensorAccessory,
    buildRepeaterRequestOptions,
    describeRequest,
    isWithinStartupGrace,
    matchesTriggerPath,
} from './accessory.ts';
import type { SensorAccessoryContext } from './config.ts';

// Partially mock node's http module so repeater fan-out calls (http.get) can be
// asserted without opening real outbound connections. Everything else (the
// real listening server in these tests) comes from the original module.
vi.mock('http', async (importOriginal) => {
    const actual = await importOriginal<typeof Http>();
    return {
        ...actual,
        get: vi.fn(() => ({ on: vi.fn() })) as unknown as typeof actual.get,
    };
});

import { get as repeaterGet, request as httpRequest, type IncomingMessage, type Server } from 'http';

describe('buildRepeaterRequestOptions', () => {
    it('builds a GET request without auth', () => {
        expect(
            buildRepeaterRequestOptions({
                host: '192.168.1.10',
                port: 8080,
                path: '/trigger',
            }),
        ).toEqual({
            host: '192.168.1.10',
            port: 8080,
            path: '/trigger',
            method: 'GET',
        });
    });

    it('adds an Authorization header when auth is configured', () => {
        expect(
            buildRepeaterRequestOptions({
                host: '192.168.1.10',
                port: 8080,
                path: '/trigger',
                auth: 'Bearer secret-token',
            }),
        ).toEqual({
            host: '192.168.1.10',
            port: 8080,
            path: '/trigger',
            method: 'GET',
            headers: {
                Authorization: 'Bearer secret-token',
            },
        });
    });

    it('coerces repeater port strings via upstream config parsing', () => {
        const options = buildRepeaterRequestOptions({
            host: 'repeater.local',
            port: 22322,
            path: '/api/on',
        });

        expect(options.port).toBe(22322);
        expect(options.method).toBe('GET');
    });
});

describe('isWithinStartupGrace', () => {
    const start = Date.now();

    it('ignores when grace is disabled (0 ms)', () => {
        expect(isWithinStartupGrace(start, 0, start + 1)).toBe(false);
    });

    it('ignores when the start time is unknown', () => {
        expect(isWithinStartupGrace(undefined, 10_000, start + 1)).toBe(false);
    });

    it('reports grace inside the window', () => {
        expect(isWithinStartupGrace(start, 10_000, start + 5_000)).toBe(true);
    });

    it('reports no grace at the window boundary', () => {
        expect(isWithinStartupGrace(start, 10_000, start + 10_000)).toBe(false);
    });

    it('reports no grace after the window', () => {
        expect(isWithinStartupGrace(start, 10_000, start + 10_001)).toBe(false);
    });
});

describe('matchesTriggerPath', () => {
    it('accepts any path when no trigger_path is configured', () => {
        expect(matchesTriggerPath(undefined, '/anything')).toBe(true);
        expect(matchesTriggerPath(undefined, undefined)).toBe(true);
        expect(matchesTriggerPath(undefined, '/motion?query=1')).toBe(true);
    });

    it('accepts an exact path match', () => {
        expect(matchesTriggerPath('/motion', '/motion')).toBe(true);
        expect(matchesTriggerPath('/motion', '/motion?query=1')).toBe(true);
    });

    it('rejects a path mismatch', () => {
        expect(matchesTriggerPath('/motion', '/other')).toBe(false);
        expect(matchesTriggerPath('/motion', '/motion/extra')).toBe(false);
    });

    it('treats a missing URL as the root path', () => {
        expect(matchesTriggerPath('/', undefined)).toBe(true);
        expect(matchesTriggerPath('/motion', undefined)).toBe(false);
    });

    it('does not throw on crafted targets that fail URL parsing', () => {
        // Absolute-form targets with out-of-range ports pass Node's HTTP parser
        // but make new URL() throw; the match must fail closed instead.
        expect(() => matchesTriggerPath('/motion', 'http://x:99999/motion')).not.toThrow();
        expect(matchesTriggerPath('/motion', 'http://x:99999/motion')).toBe(false);
    });
});

describe('describeRequest', () => {
    const request = (url: string | undefined, method = 'GET', remoteAddress = '10.0.0.1'): IncomingMessage =>
        ({ method, url, headers: {}, socket: { remoteAddress } }) as unknown as IncomingMessage;

    it('excludes query strings by default', () => {
        expect(describeRequest(request('/motion?token=secret'))).toBe('10.0.0.1 GET /motion');
    });

    it('omits valid absolute URL credentials, query, and fragment', () => {
        expect(describeRequest(request('http://user:password@example.com/motion?token=secret#fragment'))).toBe(
            '10.0.0.1 GET /motion',
        );
        expect(describeRequest(request(undefined))).toBe('10.0.0.1 GET /');
    });

    it.each(['/motion?token=%ZZsecret', '/motion?token=secret%'])('omits malformed query values: %s', (target) => {
        expect(describeRequest(request(target))).toBe('10.0.0.1 GET /motion');
    });

    it.each([
        'http://user:password@x:99999/motion?token=secret',
        'http://user:password@%zz/motion?token=secret',
        'http://user:password@x:99999/secret',
    ])('does not log any part of an unparseable target: %s', (target) => {
        expect(describeRequest(request(target))).toBe('10.0.0.1 GET [invalid request target]');
    });
});

describe('HttpMotionSensorAccessory HTTP ingress hardening', () => {
    const BASE_PORT = 28089;
    let usedPorts = 0;

    function createMockLog(): Logging {
        return {
            info: vi.fn(),
            warn: vi.fn(),
            debug: vi.fn(),
            error: vi.fn(),
        } as unknown as Logging;
    }

    function createMockApi(): API {
        class MockService {
            constructor(public name?: string) {}
            getCharacteristic(): { onGet: ReturnType<typeof vi.fn>; updateValue: ReturnType<typeof vi.fn> } {
                return {
                    onGet: vi.fn(),
                    updateValue: vi.fn(),
                };
            }
        }
        return {
            hap: {
                uuid: {
                    generate: (input: string) => `uuid-for-${input}`,
                },
                Service: {
                    AccessoryInformation: MockService,
                    MotionSensor: MockService,
                },
                Characteristic: {
                    Manufacturer: 'Manufacturer',
                    Model: 'Model',
                    SerialNumber: 'SerialNumber',
                    MotionDetected: 'MotionDetected',
                },
            },
        } as unknown as API;
    }

    type MockPlatformAccessoryResult = {
        platformAccessory: PlatformAccessory<SensorAccessoryContext>;
        motionUpdateValue: ReturnType<typeof vi.fn>;
    };

    function createMockPlatformAccessory(): MockPlatformAccessoryResult {
        // Characteristics are cached per name so tests can spy on the same
        // MotionDetected characteristic instance that setMotionDetected uses.
        const characteristics = new Map<
            string,
            { onGet: ReturnType<typeof vi.fn>; updateValue: ReturnType<typeof vi.fn> }
        >();
        const motionCharacteristic = { onGet: vi.fn(), updateValue: vi.fn() };
        characteristics.set('MotionDetected', motionCharacteristic);

        const service: Record<string, (...args: unknown[]) => unknown> = {
            getCharacteristic: (characteristic: string) => {
                let characteristicMock = characteristics.get(characteristic);
                if (!characteristicMock) {
                    characteristicMock = { onGet: vi.fn(), updateValue: vi.fn() };
                    characteristics.set(characteristic, characteristicMock);
                }
                return characteristicMock;
            },
            setCharacteristic: vi.fn(() => service),
        };

        const platformAccessory = {
            context: {},
            getService: vi.fn(() => service),
            addService: vi.fn(),
        } as unknown as PlatformAccessory<SensorAccessoryContext>;

        return { platformAccessory, motionUpdateValue: motionCharacteristic.updateValue };
    }

    const accessoriesToClose: HttpMotionSensorAccessory[] = [];

    async function createAccessory(
        configOverrides: Record<string, unknown>,
        sharedLog?: Logging,
    ): Promise<{
        accessory: HttpMotionSensorAccessory;
        port: number;
        log: Logging;
        motionUpdateValue: ReturnType<typeof vi.fn>;
    }> {
        const port = BASE_PORT + ++usedPorts;
        const log = sharedLog ?? createMockLog();
        const { platformAccessory, motionUpdateValue } = createMockPlatformAccessory();
        const accessory = new HttpMotionSensorAccessory(
            log,
            {
                name: 'Hallway',
                port,
                bind_ip: '127.0.0.1',
                ...configOverrides,
            },
            platformAccessory,
            createMockApi(),
        );
        // Register for teardown before awaiting readiness so a failed startup
        // still gets the server closed in afterEach.
        accessoriesToClose.push(accessory);
        // Poll until the listen callback has run instead of a fixed sleep.
        await waitForServerReady(accessory, log);
        return { accessory, port, log, motionUpdateValue };
    }

    async function waitForServerReady(accessory: HttpMotionSensorAccessory, log: Logging): Promise<void> {
        await vi.waitFor(
            () => {
                if (
                    (accessory as unknown as { monotonicListenStartMs?: number }).monotonicListenStartMs !== undefined
                ) {
                    return;
                }

                const serverError = vi.mocked(log.error).mock.calls[0]?.[0];
                if (serverError !== undefined) {
                    throw new Error(`HTTP server failed to start: ${String(serverError)}`);
                }

                throw new Error('HTTP server did not start within the timeout');
            },
            { timeout: 1_000, interval: 5 },
        );
    }

    async function withAccessory(configOverrides: Record<string, unknown>): Promise<{
        accessory: HttpMotionSensorAccessory;
        port: number;
        log: Logging;
        motionUpdateValue: ReturnType<typeof vi.fn>;
    }> {
        return createAccessory(configOverrides);
    }

    function handleRequest(
        accessory: HttpMotionSensorAccessory,
        options: { method: string; url: string; remoteAddress: string; headers?: Record<string, string> },
    ): { writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> } {
        const response = {
            writeHead: vi.fn(),
            end: vi.fn(),
        };
        const request = {
            method: options.method,
            url: options.url,
            headers: options.headers ?? {},
            socket: { remoteAddress: options.remoteAddress },
        };

        (
            accessory as unknown as { handleHttpRequest: (request: unknown, response: unknown) => void }
        ).handleHttpRequest(request, response);

        return response;
    }

    const repeaterEndpoint = {
        host: '192.168.1.10',
        port: 22322,
        path: '/api/on',
    };

    beforeEach(() => {
        vi.mocked(repeaterGet).mockClear();
    });

    afterEach(async () => {
        for (const accessory of accessoriesToClose.splice(0)) {
            await accessory.shutdown();
        }
    });

    it.each([
        {
            name: 'unauthenticated',
            config: { auth: { mode: 'bearer', token: 'auth-secret' } },
            auth: 'wrong-secret',
            status: 401,
            message: 'Rejected unauthenticated request',
        },
        {
            name: 'startup grace',
            config: { auth: { mode: 'bearer', token: 'auth-secret' }, startup_grace_seconds: 30 },
            auth: 'auth-secret',
            status: 503,
            message: 'Ignored request during startup grace period',
        },
        {
            name: 'nonmatching trigger',
            config: { auth: { mode: 'bearer', token: 'auth-secret' }, trigger_path: '/motion' },
            auth: 'auth-secret',
            status: 404,
            message: 'Ignored request to non-matching path',
        },
        {
            name: 'motion with no trigger',
            config: {},
            auth: 'unused-secret',
            status: 200,
            message: 'Motion detected via HTTP request',
        },
    ] as const)('redacts malformed targets in real HTTP logs: $name', async ({ config, auth, status, message }) => {
        const log = createMockLog();
        const { platformAccessory, motionUpdateValue } = createMockPlatformAccessory();
        const accessory = new HttpMotionSensorAccessory(
            log,
            { name: 'Hallway', port: 0, bind_ip: '127.0.0.1', auth: undefined, ...config },
            platformAccessory,
            createMockApi(),
        );
        accessoriesToClose.push(accessory);
        await waitForServerReady(accessory, log);
        const address = (accessory as unknown as { server: Server }).server.address();
        if (!address || typeof address === 'string') {
            throw new Error('Expected a TCP server address');
        }

        const target = 'http://url-user:url-password@localhost:99999/motion?token=query-secret';
        const actualStatus = await new Promise<number | undefined>((resolve, reject) => {
            const req = httpRequest(
                { host: '127.0.0.1', port: address.port, path: target, headers: { authorization: `Bearer ${auth}` } },
                (res) => {
                    res.resume();
                    res.on('end', () => resolve(res.statusCode));
                },
            );
            req.on('error', reject);
            req.end();
        });
        expect(actualStatus).toBe(status);
        expect(motionUpdateValue).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
        const calls = [log.info, log.warn, log.debug, log.error].flatMap((fn) => vi.mocked(fn).mock.calls);
        const logs = JSON.stringify(calls);
        expect(logs).toContain(message);
        expect(logs).toContain(status === 401 ? 'Rejected unauthenticated request' : '[invalid request target]');
        for (const secret of [
            'url-user',
            'url-password',
            'query-secret',
            'auth-secret',
            'wrong-secret',
            'unused-secret',
        ]) {
            expect(logs).not.toContain(secret);
        }
    });

    it('responds 503 and records no motion during the startup grace period', async () => {
        const { accessory, port, log, motionUpdateValue } = await withAccessory({
            startup_grace_seconds: 30,
            repeater: [repeaterEndpoint],
        });

        const response = handleRequest(accessory, {
            method: 'POST',
            url: '/motion',
            remoteAddress: `188.64.1.${port % 250}`,
        });

        expect(response.writeHead).toHaveBeenCalledWith(503, { 'Content-Type': 'text/plain' });
        expect(response.end).toHaveBeenCalledWith(expect.stringContaining('grace'));
        expect(log.warn).toHaveBeenCalledWith(
            expect.stringMatching(/Ignored request during startup grace period.*from 188\.64\.1\.\d+ POST \/motion$/),
        );
        expect(motionUpdateValue).not.toHaveBeenCalled();
        expect(vi.mocked(repeaterGet)).not.toHaveBeenCalled();
    });

    it('responds 404 when trigger_path does not match', async () => {
        const { accessory, port, log, motionUpdateValue } = await withAccessory({
            trigger_path: '/motion',
            repeater: [repeaterEndpoint],
        });

        const response = handleRequest(accessory, {
            method: 'GET',
            url: '/other',
            remoteAddress: `188.64.1.${port % 250}`,
        });

        expect(response.writeHead).toHaveBeenCalledWith(404, { 'Content-Type': 'text/plain' });
        expect(response.end).toHaveBeenCalledWith(expect.stringContaining('Not Found'));
        expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('non-matching path'));
        expect(motionUpdateValue).not.toHaveBeenCalled();
        expect(vi.mocked(repeaterGet)).not.toHaveBeenCalled();
    });

    it('still triggers motion on a matching path when trigger_path is set', async () => {
        const { accessory, port, log, motionUpdateValue } = await withAccessory({
            trigger_path: '/motion',
            reset_timeout: 1,
            repeater: [repeaterEndpoint],
        });

        const response = handleRequest(accessory, {
            method: 'GET',
            url: '/motion',
            remoteAddress: `188.64.1.${port % 250}`,
        });

        expect(response.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'text/plain' });
        expect(log.debug).toHaveBeenCalledWith(
            expect.stringMatching(/Motion detected via HTTP request from 188\.64\.1\.\d+ GET \/motion$/),
        );
        expect(motionUpdateValue).toHaveBeenCalledWith(true);
        expect(vi.mocked(repeaterGet)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(repeaterGet).mock.calls[0]?.[0]).toEqual(buildRepeaterRequestOptions(repeaterEndpoint));
    });

    it('triggers motion normally once the grace window has elapsed', async () => {
        const { accessory, port, motionUpdateValue } = await withAccessory({ startup_grace_seconds: 30 });

        const startedAt = (accessory as unknown as { monotonicListenStartMs?: number }).monotonicListenStartMs;
        expect(startedAt).toBeDefined();

        const nowSpy = vi.spyOn(performance, 'now').mockReturnValue((startedAt ?? 0) + 31_000);
        try {
            const response = handleRequest(accessory, {
                method: 'POST',
                url: '/motion',
                remoteAddress: `188.64.1.${port % 250}`,
            });

            expect(response.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'text/plain' });
            expect(motionUpdateValue).toHaveBeenCalledWith(true);
        } finally {
            nowSpy.mockRestore();
        }
    });

    it('responds 401 to unauthenticated requests before the grace and path checks when auth is configured', async () => {
        const { accessory, port, motionUpdateValue } = await withAccessory({
            auth: { mode: 'bearer', token: 'secret-token' },
            startup_grace_seconds: 30,
            trigger_path: '/motion',
        });

        // During the grace window ...
        const duringGrace = handleRequest(accessory, {
            method: 'POST',
            url: '/motion',
            remoteAddress: `188.64.1.${port % 250}`,
        });
        expect(duringGrace.writeHead).toHaveBeenCalledWith(401, { 'Content-Type': 'text/plain' });

        // ... and with a non-matching path: the auth check must run first.
        const nonMatchingPath = handleRequest(accessory, {
            method: 'POST',
            url: '/other',
            remoteAddress: `188.64.1.${port % 250}`,
        });
        expect(nonMatchingPath.writeHead).toHaveBeenCalledWith(401, { 'Content-Type': 'text/plain' });

        expect(motionUpdateValue).not.toHaveBeenCalled();
    });

    it('answers 503 for non-matching paths during the startup grace period (grace takes precedence)', async () => {
        const { accessory, port, log, motionUpdateValue } = await withAccessory({
            startup_grace_seconds: 30,
            trigger_path: '/motion',
            repeater: [repeaterEndpoint],
        });

        const response = handleRequest(accessory, {
            method: 'POST',
            url: '/other',
            remoteAddress: `188.64.1.${port % 250}`,
        });

        expect(response.writeHead).toHaveBeenCalledWith(503, { 'Content-Type': 'text/plain' });
        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Ignored request during startup grace period'));
        expect(motionUpdateValue).not.toHaveBeenCalled();
        expect(vi.mocked(repeaterGet)).not.toHaveBeenCalled();
    });

    it('responds 503 to authenticated requests during the startup grace period', async () => {
        const { accessory, port, motionUpdateValue } = await withAccessory({
            auth: { mode: 'bearer', token: 'secret-token' },
            startup_grace_seconds: 30,
        });

        const response = handleRequest(accessory, {
            method: 'POST',
            url: '/motion',
            remoteAddress: `188.64.1.${port % 250}`,
            headers: { authorization: 'Bearer secret-token' },
        });

        expect(response.writeHead).toHaveBeenCalledWith(503, { 'Content-Type': 'text/plain' });
        expect(motionUpdateValue).not.toHaveBeenCalled();
    });

    it('still triggers on malformed request targets when no trigger_path is configured', async () => {
        const { accessory, port, motionUpdateValue } = await withAccessory({});

        const response = handleRequest(accessory, {
            method: 'GET',
            url: 'http://x:99999/motion',
            remoteAddress: `188.64.1.${port % 250}`,
        });

        expect(response.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'text/plain' });
        expect(motionUpdateValue).toHaveBeenCalledWith(true);
    });

    it('responds 404, without crashing, to malformed request targets when trigger_path is set', async () => {
        const { accessory, port, log, motionUpdateValue } = await withAccessory({ trigger_path: '/motion' });

        const response = handleRequest(accessory, {
            method: 'GET',
            url: 'http://x:99999/motion',
            remoteAddress: `188.64.1.${port % 250}`,
        });

        expect(response.writeHead).toHaveBeenCalledWith(404, { 'Content-Type': 'text/plain' });
        expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('non-matching path'));
        expect(motionUpdateValue).not.toHaveBeenCalled();
    });

    it('triggers motion for a matching path that carries a query string', async () => {
        const { accessory, port, motionUpdateValue } = await withAccessory({ trigger_path: '/motion' });

        const response = handleRequest(accessory, {
            method: 'GET',
            url: '/motion?source=test',
            remoteAddress: `188.64.1.${port % 250}`,
        });

        expect(response.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'text/plain' });
        expect(motionUpdateValue).toHaveBeenCalledWith(true);
    });

    it('does not log arbitrary repeater error messages that may contain secrets', async () => {
        vi.mocked(repeaterGet).mockImplementationOnce(
            () =>
                ({
                    on: (_event: string, handler: (error: Error) => void) => {
                        handler(new Error('request failed for http://host/path?token=injected-error-secret'));
                    },
                }) as unknown as ReturnType<typeof repeaterGet>,
        );
        const { accessory, log } = await withAccessory({ repeater: [repeaterEndpoint] });

        handleRequest(accessory, { method: 'GET', url: '/motion', remoteAddress: '127.0.0.1' });

        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Repeater request'));
        expect(vi.mocked(log.warn).mock.calls.flat().join(' ')).not.toContain('injected-error-secret');
    });

    it('attributes interleaved repeater failures to sensors sharing a logger without logging secrets', async () => {
        const handlers: ((error: Error) => void)[] = [];
        vi.mocked(repeaterGet).mockImplementation(
            () =>
                ({
                    on: (_event: string, handler: (error: Error) => void) => {
                        handlers.push(handler);
                    },
                }) as unknown as ReturnType<typeof repeaterGet>,
        );
        const log = createMockLog();
        const endpoint = {
            host: 'private-host-secret',
            port: 22322,
            path: '/path-secret?token=query-secret',
            auth: 'auth-secret',
        };
        const first = await createAccessory({ name: 'name-secret', repeater: [endpoint] }, log);
        const second = await createAccessory({ name: 'other-secret', repeater: [endpoint] }, log);
        expect(first.port).not.toBe(second.port);
        try {
            handleRequest(first.accessory, { method: 'GET', url: '/motion', remoteAddress: '127.0.0.1' });
            handleRequest(second.accessory, { method: 'GET', url: '/motion', remoteAddress: '127.0.0.1' });
            expect(handlers).toHaveLength(2);
            const [firstHandler, secondHandler] = handlers;
            if (!firstHandler || !secondHandler) {
                throw new Error('Expected both repeater error handlers');
            }
            await new Promise<void>((resolve) =>
                setImmediate(() => {
                    secondHandler(Object.assign(new Error('error-message-secret'), { code: 'error-code-secret' }));
                    firstHandler(new Error('another-error-secret'));
                    resolve();
                }),
            );
            expect(vi.mocked(log.warn).mock.calls.map(([message]) => message)).toEqual([
                `Repeater request #1 for sensor port ${second.port} failed (transport failure)`,
                `Repeater request #1 for sensor port ${first.port} failed (transport failure)`,
            ]);
            const warnings = vi.mocked(log.warn).mock.calls.flat().join(' ');
            for (const secret of [
                'name-secret',
                'other-secret',
                'private-host-secret',
                'path-secret',
                'query-secret',
                'auth-secret',
                'error-message-secret',
                'error-code-secret',
                'another-error-secret',
            ]) {
                expect(warnings).not.toContain(secret);
            }
        } finally {
            vi.mocked(repeaterGet).mockImplementation(
                () => ({ on: vi.fn() }) as unknown as ReturnType<typeof repeaterGet>,
            );
        }
    });

    it('handles synchronous repeater errors without exposing their messages', async () => {
        vi.mocked(repeaterGet).mockImplementationOnce(() => {
            throw Object.assign(new Error('invalid request http://host/path?token=sync-error-secret'), {
                code: 'sync-code-secret',
            });
        });
        const { accessory, port, log, motionUpdateValue } = await withAccessory({ repeater: [repeaterEndpoint] });

        const response = handleRequest(accessory, { method: 'GET', url: '/motion', remoteAddress: '127.0.0.1' });

        expect(response.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'text/plain' });
        expect(motionUpdateValue).toHaveBeenCalledWith(true);
        expect(log.warn).toHaveBeenCalledWith(
            `Repeater request #1 for sensor port ${port} failed (request construction failure)`,
        );
        expect(vi.mocked(log.warn).mock.calls.flat().join(' ')).not.toContain('sync-error-secret');
        expect(vi.mocked(log.warn).mock.calls.flat().join(' ')).not.toContain('sync-code-secret');
    });

    it('keeps the query string out of the motion-detected log', async () => {
        const { accessory, port, log } = await withAccessory({});

        handleRequest(accessory, {
            method: 'GET',
            url: '/motion?token=secret',
            remoteAddress: `188.64.2.${port % 250}`,
        });

        expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('Motion detected via HTTP request'));
        expect(log.debug).not.toHaveBeenCalledWith(expect.stringContaining('token=secret'));
    });
});
