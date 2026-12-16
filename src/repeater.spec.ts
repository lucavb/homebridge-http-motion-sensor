import { createServer, get, type Server } from 'http';
import type { AddressInfo } from 'net';
import type { API, Logging, PlatformAccessory } from 'homebridge';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HttpMotionSensorAccessory } from './accessory.ts';
import type { SensorAccessoryContext } from './config.ts';

const QUERY_SECRET = 'outbound-query-secret';
const AUTH_SECRET = 'outbound-auth-secret';
const REPEATER_PATH = `/hook?token=${QUERY_SECRET}&x=1`;

function createLog(): Logging {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logging;
}

function createAccessory(log: Logging, repeaterPort: number, paths = [REPEATER_PATH]): HttpMotionSensorAccessory {
    const characteristic = { onGet: vi.fn(), updateValue: vi.fn() };
    const service = { setCharacteristic: vi.fn(), getCharacteristic: vi.fn(() => characteristic) };
    service.setCharacteristic.mockReturnValue(service);
    const platform = {
        context: {},
        getService: vi.fn(() => service),
        addService: vi.fn(),
    } as unknown as PlatformAccessory<SensorAccessoryContext>;
    const api = {
        hap: {
            Service: { AccessoryInformation: class {}, MotionSensor: class {} },
            Characteristic: {
                Manufacturer: 'Manufacturer',
                Model: 'Model',
                SerialNumber: 'SerialNumber',
                MotionDetected: 'MotionDetected',
            },
        },
    } as unknown as API;
    return new HttpMotionSensorAccessory(
        log,
        {
            name: 'Hallway',
            auth: undefined,
            bind_ip: '127.0.0.1',
            // Bypass production validation for an ephemeral listener; logs use this configured value, not its assigned port.
            port: 0,
            repeater: paths.map((path) => ({
                host: '127.0.0.1',
                port: repeaterPort,
                path,
                auth: `Bearer ${AUTH_SECRET}`,
            })),
        },
        platform,
        api,
    );
}

function portOf(server: Server): number {
    return (server.address() as AddressInfo).port;
}

function request(port: number): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
        get({ host: '127.0.0.1', port, path: '/motion' }, (response) => {
            response.resume();
            response.on('end', () => resolve(response.statusCode));
        }).on('error', reject);
    });
}

describe('repeater logging with real HTTP', () => {
    const servers: Server[] = [];
    const accessories: HttpMotionSensorAccessory[] = [];

    afterEach(async () => {
        for (const accessory of accessories.splice(0)) {
            await accessory.shutdown();
        }
        for (const server of servers.splice(0)) {
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        }
    });

    it.each([204, 500, 'reset'] as const)(
        'forwards the unchanged request without logging credentials on %s',
        async (outcome) => {
            const received: { path?: string; authorization?: string; method?: string }[] = [];
            const repeater = createServer((incoming, response) => {
                received.push({
                    path: incoming.url,
                    authorization: incoming.headers.authorization,
                    method: incoming.method,
                });
                if (outcome === 'reset') {
                    incoming.socket.destroy();
                } else {
                    response.writeHead(outcome).end();
                }
            });
            servers.push(repeater);
            await new Promise<void>((resolve) => repeater.listen(0, '127.0.0.1', resolve));
            const log = createLog();
            const accessory = createAccessory(log, portOf(repeater));
            accessories.push(accessory);
            await vi.waitFor(() => expect(log.info).toHaveBeenCalled(), { timeout: 1_000, interval: 5 });
            const sensor = (accessory as unknown as { server: Server }).server;

            expect(await request(portOf(sensor))).toBe(200);
            const expectedLog = outcome === 'reset' ? log.warn : log.debug;
            await vi.waitFor(
                () =>
                    expect(expectedLog).toHaveBeenCalledWith(
                        outcome === 'reset'
                            ? 'Repeater request #1 for sensor port 0 failed (transport failure)'
                            : 'Repeater request #1 for sensor port 0 successful',
                    ),
                { timeout: 1_000, interval: 5 },
            );
            expect(received).toEqual([{ path: REPEATER_PATH, authorization: `Bearer ${AUTH_SECRET}`, method: 'GET' }]);
            const logs = [log.info, log.warn, log.error, log.debug]
                .flatMap((method) => vi.mocked(method).mock.calls)
                .flat()
                .join(' ');
            expect(logs).not.toContain(QUERY_SECRET);
            expect(logs).not.toContain(AUTH_SECRET);
        },
    );

    it('continues fan-out and motion after a real synchronous invalid-path error', async () => {
        const received: string[] = [];
        const repeater = createServer((incoming, response) => {
            received.push(incoming.url ?? '');
            response.writeHead(204).end();
        });
        servers.push(repeater);
        await new Promise<void>((resolve) => repeater.listen(0, '127.0.0.1', resolve));
        const log = createLog();
        const accessory = createAccessory(log, portOf(repeater), [`/bad path?token=${QUERY_SECRET}`, REPEATER_PATH]);
        accessories.push(accessory);
        await vi.waitFor(() => expect(log.info).toHaveBeenCalled(), { timeout: 1_000, interval: 5 });
        const sensor = (accessory as unknown as { server: Server }).server;

        expect(await request(portOf(sensor))).toBe(200);
        await vi.waitFor(
            () => expect(log.debug).toHaveBeenCalledWith('Repeater request #2 for sensor port 0 successful'),
            {
                timeout: 1_000,
                interval: 5,
            },
        );
        expect(log.warn).toHaveBeenCalledWith(
            'Repeater request #1 for sensor port 0 failed (request construction failure)',
        );
        expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('Motion detected via HTTP request'));
        expect(received).toEqual([REPEATER_PATH]);
        const logs = [log.info, log.warn, log.error, log.debug]
            .flatMap((method) => vi.mocked(method).mock.calls)
            .flat()
            .join(' ');
        expect(logs).not.toContain(QUERY_SECRET);
        expect(logs).not.toContain(AUTH_SECRET);
    });
});
