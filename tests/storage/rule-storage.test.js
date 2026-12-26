// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '../../src');
const scripts = [
    'lib/underscore-min.js',
    'js/common.js',
    'js/urlChecker.js',
    'js/storage/storageUtils.js',
    'js/storage/storageLocal.js',
    'js/storage/storageSync.js',
    'js/storage/ruleStorage.js'
];

const clone = (value) => value === undefined ? value : JSON.parse(JSON.stringify(value));
const wait = () => new Promise((resolve) => setTimeout(resolve, 20));

// Loads the real sources against an in-memory chrome API
function loadExtension() {
    const data = { local: {}, sync: {} };
    const listeners = [];
    const notify = (changes, area) => listeners.forEach((listener) => listener(changes, area));
    const storageArea = (area) => ({
        get(keys, callback) {
            setImmediate(() => {
                const found = [].concat(keys).filter((key) => key in data[area]);
                callback(Object.fromEntries(found.map((key) => [key, clone(data[area][key])])));
            });
        },
        set(items, callback) {
            setImmediate(() => {
                const changes = {};
                for (const key in items) {
                    changes[key] = { oldValue: data[area][key], newValue: clone(items[key]) };
                    data[area][key] = clone(items[key]);
                }
                notify(changes, area);
                callback && callback();
            });
        },
        remove(key, callback) {
            setImmediate(() => {
                const changes = { [key]: { oldValue: data[area][key] } };
                delete data[area][key];
                notify(changes, area);
                callback && callback();
            });
        },
        getBytesInUse(keys, callback) {
            callback(0);
        }
    });

    const fetches = [];
    const context = vm.createContext({
        chrome: {
            storage: {
                local: storageArea('local'),
                sync: storageArea('sync'),
                onChanged: { addListener: (listener) => listeners.push(listener) }
            },
            i18n: { getMessage: (key) => key },
            runtime: {
                sendMessage: (message, callback) => setImmediate(() => callback && callback({ result: '42' }))
            }
        },
        console: { log() {}, warn() {}, error() {} },
        setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
        clearTimeout,
        fetch: () => new Promise((resolve) => {
            fetches.push(() => resolve({ status: 200, text: async () => '<p></p>' }));
        })
    });
    scripts.forEach((script) => vm.runInContext(readFileSync(join(srcDir, script), 'utf-8'), context));

    return { context, data, fetches, ruleStorage: context.ruleStorage };
}

const rule = { id: '1', title: 'Price', url: 'https://example.com', selector: 'p', value: '41', history: [] };

describe('Rule storage', () => {
    let ext;

    beforeEach(async () => {
        ext = loadExtension();
        await ext.ruleStorage.saveRule(clone(rule));
    });

    it('removes all data of a deleted rule', async () => {
        await ext.ruleStorage.deleteRule('1');

        expect(ext.data.sync).toEqual({ ruleKeys: [] });
        expect(ext.data.local).toEqual({ ruleKeys: [] });
    });

    it('does not bring back a rule deleted while it was being checked', async () => {
        const stored = await ext.ruleStorage.readRule('1');
        let saved;
        ext.context.checkAndUpdate(stored, (updated) => {
            saved = ext.ruleStorage.updateRule(updated);
        });
        await wait();

        await ext.ruleStorage.deleteRule('1');
        ext.fetches[0]();
        await wait();

        expect(await saved).toBe(false);
        expect(ext.data.sync).toEqual({ ruleKeys: [] });
        expect(ext.data.local).toEqual({ ruleKeys: [] });
    });

    it('cleans up broken rules left by earlier versions', async () => {
        ext.data.sync['2'] = { id: '2' };
        ext.data.local['2'] = { id: '2', value: '42' };
        ext.data.sync.ruleKeys = ['1', '2'];

        const rules = await ext.ruleStorage.readRules();

        expect(rules.map((r) => r.id)).toEqual(['1']);
        expect(ext.data.sync['2']).toBeUndefined();
        expect(ext.data.local['2']).toBeUndefined();
        expect(ext.data.sync.ruleKeys).toEqual(['1']);
    });

    it('keeps the key of a rule that has not synced yet', async () => {
        ext.data.sync.ruleKeys = ['1', '3'];

        const rules = await ext.ruleStorage.readRules();

        expect(rules.map((r) => r.id)).toEqual(['1']);
        expect(ext.data.sync.ruleKeys).toEqual(['1', '3']);
    });

    it('keeps processing operations after one fails', async () => {
        const failed = ext.context.storageQueue.enqueue(() => Promise.reject(new Error('quota')));
        await expect(failed).rejects.toThrow('quota');

        expect((await ext.ruleStorage.readRules()).length).toBe(1);
    });
});
