import { HttpException } from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';
import type { Config } from '@/core/config/config.types';
import type { ReceivedUpload } from '../transformation.service';
import { TransformationType } from '../transformation.types';
import {
  type TextField,
  TextTransformationOperation,
} from './text-transformation.operation';

describe('TextTransformationOperation', () => {
  const limits: Partial<Config> = {
    TRANSFORMATION_TEXT_CSV_MAX_BYTES: 100,
    TRANSFORMATION_TEXT_JSON_MAX_BYTES: 200,
    TRANSFORMATION_TEXT_XML_MAX_BYTES: 300,
    TRANSFORMATION_TEXT_YAML_MAX_BYTES: 400,
    TRANSFORMATION_TEXT_RESULT_MAX_BYTES: 1000,
  };
  const config = {
    get: (key: keyof Config) => limits[key],
  } as unknown as ConfigService;
  const operation = new TextTransformationOperation(config);

  /** A valid `data.csv → json` upload, with `overrides` applied. */
  const received = (
    overrides: Partial<ReceivedUpload<TextField>['upload']> = {},
  ): ReceivedUpload<TextField> => ({
    upload: {
      file: undefined,
      size: 10,
      mimetype: 'text/csv',
      extension: 'csv',
      fields: { targetFormat: 'json' },
      ...overrides,
    },
    inputPath: '/tmp/never-read',
  });

  /** The status and `code` `prepare` throws with. */
  const failure = (upload: ReceivedUpload<TextField>) => {
    try {
      operation.prepare(upload);
    } catch (error) {
      if (!(error instanceof HttpException)) {
        throw error;
      }
      const body = error.getResponse() as { code: string };
      return { status: error.getStatus(), code: body.code };
    }
    throw new Error('prepare did not throw');
  };

  describe('rules for the upload reader', () => {
    it('is a file operation with the result limit from config', () => {
      expect(operation.type).toBe(TransformationType.FILE);
      expect(operation.maxOutputBytes).toBe(1000);
    });

    it('allows only targetFormat and save', () => {
      expect(operation.upload.fields).toEqual(['targetFormat', 'save']);
    });

    it('lets the reader stop at the largest input limit', () => {
      expect(operation.upload.maxFileBytes).toBe(400);
    });
  });

  describe('a valid request', () => {
    it('detects the source from the extension and keeps the target', () => {
      expect(operation.prepare(received())).toEqual({
        source: 'csv',
        target: 'json',
        params: {},
        save: false,
      });
    });

    it.each([
      ['csv', 'csv'],
      ['json', 'json'],
      ['xml', 'xml'],
      ['yaml', 'yaml'],
      ['yml', 'yaml'],
    ])('reads .%s as %s', (extension, source) => {
      const target = source === 'json' ? 'csv' : 'json';
      const prepared = operation.prepare(
        received({
          extension,
          mimetype: 'application/octet-stream',
          fields: { targetFormat: target },
        }),
      );
      expect(prepared.source).toBe(source);
      expect(prepared.target).toBe(target);
    });

    it.each([
      ['csv', 'text/csv; charset=utf-8'],
      ['csv', 'application/vnd.ms-excel'],
      ['json', 'application/json'],
      ['xml', 'text/xml'],
      ['yaml', 'application/x-yaml'],
      ['yaml', 'TEXT/YAML'],
      ['json', 'text/plain'],
      ['xml', ''],
    ])('accepts .%s sent as "%s"', (extension, mimetype) => {
      const upload = received({
        extension,
        mimetype,
        fields: { targetFormat: 'csv' === extension ? 'json' : 'csv' },
      });
      expect(() => operation.prepare(upload)).not.toThrow();
    });

    it.each([
      [undefined, false],
      ['false', false],
      ['true', true],
    ])('reads save=%s as %s', (save, expected) => {
      const upload = received({ fields: { targetFormat: 'json', save } });
      expect(operation.prepare(upload).save).toBe(expected);
    });

    it('accepts a file exactly at its format limit', () => {
      expect(() => operation.prepare(received({ size: 100 }))).not.toThrow();
    });
  });

  describe('415 unsupported_media_type', () => {
    const unsupported = { status: 415, code: 'unsupported_media_type' };

    it.each([null, 'txt', 'csv2', 'toString', '__proto__'])(
      'refuses the extension %s',
      (extension) => {
        expect(failure(received({ extension }))).toEqual(unsupported);
      },
    );

    it.each(['application/json', 'image/png', 'text/html'])(
      'refuses a .csv sent as %s',
      (mimetype) => {
        expect(failure(received({ mimetype }))).toEqual(unsupported);
      },
    );

    it.each(['pdf', 'JSON', 'yml', ' json'])(
      'refuses targetFormat=%s',
      (targetFormat) => {
        expect(failure(received({ fields: { targetFormat } }))).toEqual(
          unsupported,
        );
      },
    );
  });

  describe('413 payload_too_large', () => {
    it('checks the limit of the detected format, not the largest one', () => {
      // 101 bytes passed the reader (limit 400) but is over the CSV limit.
      expect(failure(received({ size: 101 }))).toEqual({
        status: 413,
        code: 'payload_too_large',
      });
    });

    it('uses each format its own limit', () => {
      const yaml = received({
        extension: 'yaml',
        mimetype: 'application/yaml',
        size: 400,
      });
      expect(() => operation.prepare(yaml)).not.toThrow();
    });
  });

  describe('400 bad_request', () => {
    const badRequest = { status: 400, code: 'bad_request' };

    it.each([undefined, ''])('refuses targetFormat=%p', (targetFormat) => {
      expect(failure(received({ fields: { targetFormat } }))).toEqual(
        badRequest,
      );
    });

    it('refuses the same source and target', () => {
      expect(failure(received({ fields: { targetFormat: 'csv' } }))).toEqual(
        badRequest,
      );
    });

    it('refuses .yml → yaml as the same format', () => {
      const upload = received({
        extension: 'yml',
        mimetype: 'application/yaml',
        fields: { targetFormat: 'yaml' },
      });
      expect(failure(upload)).toEqual(badRequest);
    });

    it.each(['TRUE', '1', 'yes', ''])('refuses save=%p', (save) => {
      const upload = received({ fields: { targetFormat: 'json', save } });
      expect(failure(upload)).toEqual(badRequest);
    });
  });
});
