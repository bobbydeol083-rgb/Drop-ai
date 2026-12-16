// Drop AI — Phase A2 tests: native MOGRT placement wiring.
// placeAsset's MOGRT branch must call __dropai.placeMogrt (never
// file-insert via insertClip/importMedia), and the panel's jsx-builders
// MOGRT branch must emit the same native call at the playhead.
// Unit tests with a mock exec — live Premiere export proof is still
// pending on the boss's machine and is NOT claimed here.
// Copyright by Dork Industry.

import { describe, it, expect } from 'vitest';
import { placeAsset } from '../packages/assets/place.js';
import builders from '../plugins/premiere/cep/js/jsx-builders.js';

const MOGRT_PATH = 'C:/Users/dorkt/presets/kinetic-01/Template.mogrt';

function mockStore(assets) {
    return { resolve: (q) => assets[q] || null };
}

// Mock exec: records every JSX string; returns canned Premiere results
// keyed on the JSX content, like the real relay-client's parsed JSON.
function mockExec(seen) {
    return async (jsx) => {
        seen.push(jsx);
        if (jsx.includes('placeMogrtWithParams')) {
            return {
                ok: true,
                placed: true,
                assetKind: 'mogrt',
                track: 2,
                trackAdded: true,
                clipName: 'Placed.mogrt',
                startTicks: '254016000000',
                endTicks: '2794176000000',
                audioTrackFallback: false,
                paramsSupport: { support: 'ok', written: ['Text'], errors: [] },
            };
        }
        if (jsx.includes('__dropai.placeMogrt(')) {
            return {
                ok: true,
                placed: true,
                assetKind: 'mogrt',
                track: 2,
                trackAdded: true,
                clipName: 'Placed.mogrt',
                startTicks: '254016000000',
                endTicks: '2794176000000',
                audioTrackFallback: false,
            };
        }
        if (jsx.includes('importMedia')) {
            return { imported: 1, errors: [] };
        }
        if (jsx.includes('insertClip')) {
            return { ok: true };
        }
        return {};
    };
}

describe('placeAsset MOGRT branch — native importMGT placement', () => {
    it('calls __dropai.placeMogrt with ticks as a string, never insertClip/importMedia', async () => {
        const seen = [];
        const store = mockStore({
            kinetic: { id: 'kinetic', name: 'Kinetic 01', type: 'mogrt', path: MOGRT_PATH },
        });
        const res = await placeAsset({
            store,
            exec: mockExec(seen),
            asset: 'kinetic',
            positionTicks: '254016000000',
        });
        expect(seen).toHaveLength(1);
        expect(seen[0]).toContain('__dropai.placeMogrt(');
        expect(seen[0]).toContain('"254016000000"');
        expect(seen[0]).not.toContain('insertClip');
        expect(seen[0]).not.toContain('importMedia');
        expect(res.ok).toBe(true);
        expect(res.placed).toBe(true);
        expect(res.inserted).toBe(true);
        expect(res.track).toBe(2);
        expect(res.trackAdded).toBe(true);
        expect(res.clipName).toBe('Placed.mogrt');
    });

    it('routes textParams to placeMogrtWithParams and carries paramsSupport through', async () => {
        const seen = [];
        const store = mockStore({
            kinetic: { id: 'kinetic', name: 'Kinetic 01', type: 'mogrt', path: MOGRT_PATH },
        });
        const res = await placeAsset({
            store,
            exec: mockExec(seen),
            asset: 'kinetic',
            positionTicks: '254016000000',
            textParams: { Text: 'HELLO' },
        });
        expect(seen).toHaveLength(1);
        expect(seen[0]).toContain('__dropai.placeMogrtWithParams(');
        expect(seen[0]).toContain('HELLO');
        expect(res.paramsSupport).toEqual({ support: 'ok', written: ['Text'], errors: [] });
    });

    it('a JSX error result throws instead of claiming placement', async () => {
        const store = mockStore({
            kinetic: { id: 'kinetic', name: 'Kinetic 01', type: 'mogrt', path: MOGRT_PATH },
        });
        const exec = async () => ({ error: 'no free video track', code: 'no-free-video-track' });
        await expect(
            placeAsset({ store, exec, asset: 'kinetic', positionTicks: '254016000000' })
        ).rejects.toThrow(/MOGRT placement failed: no free video track/);
    });

    it('missing positionTicks throws before any exec call', async () => {
        const seen = [];
        const store = mockStore({
            kinetic: { id: 'kinetic', name: 'Kinetic 01', type: 'mogrt', path: MOGRT_PATH },
        });
        await expect(
            placeAsset({ store, exec: mockExec(seen), asset: 'kinetic' })
        ).rejects.toThrow(/positionTicks is required to place a MOGRT/);
        expect(seen).toHaveLength(0);
    });

    it('audio-track fallback from Premiere is surfaced, with a plain note', async () => {
        const store = mockStore({
            kinetic: { id: 'kinetic', name: 'Kinetic 01', type: 'mogrt', path: MOGRT_PATH },
        });
        const exec = async (jsx) => {
            if (jsx.includes('__dropai.placeMogrt(')) {
                return {
                    ok: true, placed: true, assetKind: 'mogrt', track: 1,
                    trackAdded: false, clipName: 'Placed.mogrt',
                    startTicks: '0', endTicks: '1000', audioTrackFallback: true,
                };
            }
            return {};
        };
        const res = await placeAsset({
            store, exec, asset: 'kinetic', positionTicks: '0',
        });
        expect(res.audioTrackFallback).toBe(true);
        expect(res.note).toMatch(/audio track 0 was passed/);
    });

    it('a .mogrt path with a non-mogrt type still takes the native path', async () => {
        const seen = [];
        const store = mockStore({
            other: { id: 'other', name: 'Weird', type: 'other', path: MOGRT_PATH },
        });
        await placeAsset({ store, exec: mockExec(seen), asset: 'other', positionTicks: '0' });
        expect(seen[0]).toContain('__dropai.placeMogrt(');
    });

    it('non-MOGRT media still uses the importMedia + insertClip path', async () => {
        const seen = [];
        const store = mockStore({
            clip: { id: 'clip', name: 'Clip', type: 'other', path: 'C:/media/clip.mp4' },
        });
        await placeAsset({ store, exec: mockExec(seen), asset: 'clip', positionTicks: '0' });
        expect(seen.join('\n')).toContain('importMedia');
        expect(seen.join('\n')).toContain('insertClip');
        expect(seen.join('\n')).not.toContain('placeMogrt');
    });
});

describe('jsx-builders MOGRT branch — panel path agrees with MCP path', () => {
    it('emits __dropai.placeMogrt at the playhead, never insertClip/importFiles', () => {
        const jsx = builders.buildPlaceJsx(MOGRT_PATH);
        expect(jsx).toContain('__dropai.placeMogrt(');
        expect(jsx).toContain('getPlayerPosition');
        expect(jsx).not.toContain('insertClip');
        expect(jsx).not.toContain('importFiles');
        expect(jsx).not.toContain('mogrt:true');
    });

    it('returns placeMogrt JSON directly (no double-stringify, no legacy shape)', () => {
        const jsx = builders.buildPlaceJsx(MOGRT_PATH);
        // The snippet's value IS placeMogrt's JSON string: it must not wrap
        // it in another JSON.stringify object.
        expect(jsx).toContain('__dropai.placeMogrt(');
        expect(jsx).not.toContain('JSON.stringify({ok:true, mogrt');
    });

    it('audio branch is untouched (still insertClip on an audio track)', () => {
        const jsx = builders.buildPlaceJsx('C:/media/sfx.mp3');
        expect(jsx).toContain('insertClip');
        expect(jsx).not.toContain('placeMogrt');
    });
});
