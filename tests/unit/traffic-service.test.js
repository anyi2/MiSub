import { describe, expect, it } from 'vitest';
import {
    buildTrafficUserInfoHeader,
    safeTrafficBytes,
    constantTimeEqual,
} from '../../functions/services/traffic-service.js';

describe('Anyi traffic service helpers', () => {
    it('emits expiry-only UserInfo when quota is unlimited', () => {
        expect(
            buildTrafficUserInfoHeader({
                uploadBytes: 10,
                downloadBytes: 20,
                totalBytes: 0,
                expire: 1798732800,
            })
        ).toBe('upload=10; download=20; total=0; expire=1798732800');
    });

    it('emits quota UserInfo when expiry is not configured', () => {
        expect(
            buildTrafficUserInfoHeader({
                uploadBytes: 10,
                downloadBytes: 20,
                totalBytes: 100,
                expire: 0,
            })
        ).toBe('upload=10; download=20; total=100; expire=0');
    });

    it('emits usage-only UserInfo for unlimited accounts', () => {
        expect(
            buildTrafficUserInfoHeader({
                uploadBytes: 10,
                downloadBytes: 20,
                totalBytes: 0,
                expire: 0,
            })
        ).toBe('upload=10; download=20; total=0; expire=0');
    });

    it('omits UserInfo only when usage, quota, and expiry are all unset', () => {
        expect(buildTrafficUserInfoHeader()).toBeNull();
    });

    it('rejects negative and unsafe counters', () => {
        expect(() => safeTrafficBytes(-1)).toThrow();
        expect(() => safeTrafficBytes(Number.MAX_SAFE_INTEGER + 1)).toThrow();
    });

    it('compares bearer hashes without early character exit', () => {
        expect(constantTimeEqual('aabbcc', 'aabbcc')).toBe(true);
        expect(constantTimeEqual('aabbcc', 'aabbcd')).toBe(false);
        expect(constantTimeEqual('short', 'longer')).toBe(false);
    });
});
