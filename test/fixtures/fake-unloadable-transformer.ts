/**
 * A transformer file whose library can't be loaded, like `sharp` without
 * its native binary for this system: it throws on `require`, before any
 * export exists. Kept apart from `fake-transformers.ts`, which must load.
 */
export {};

throw new Error('Could not load the library: /usr/lib/secret.so');
