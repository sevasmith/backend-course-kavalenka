import {
  TransformationStatus,
  TransformationType,
} from '../transformation.types';
import { toTransformationHistoryItem } from './transformation-history-item';
import { TransformationHistoryRow } from './transformation-history-sql';

const ROW: TransformationHistoryRow = {
  id: '6f1c2a4e-1111-4222-8333-944455556666',
  type: TransformationType.IMAGE,
  sourceFormat: 'png',
  targetFormat: 'webp',
  status: TransformationStatus.ERROR,
  inputSize: 2048,
  outputSize: null,
  durationMs: 37,
  errorCode: 'image_decode_failed',
  createdAt: new Date('2026-12-01T09:00:00.123Z'),
  createdAtExact: '2026-12-01T09:00:00.123456Z',
};

describe('toTransformationHistoryItem', () => {
  it('copies the metadata and fills the storage fields until 2.4', () => {
    expect(toTransformationHistoryItem(ROW)).toEqual({
      id: ROW.id,
      type: 'image',
      sourceFormat: 'png',
      targetFormat: 'webp',
      status: 'error',
      inputSize: 2048,
      outputSize: null,
      durationMs: 37,
      errorCode: 'image_decode_failed',
      createdAt: '2026-12-01T09:00:00.123Z',
      storageStatus: 'not_requested',
      hasStoredFile: false,
      fileExpiresAt: null,
    });
  });

  it('copies a successful text row: outputSize set, errorCode null', () => {
    const success: TransformationHistoryRow = {
      ...ROW,
      type: TransformationType.FILE,
      sourceFormat: 'csv',
      targetFormat: 'json',
      status: TransformationStatus.SUCCESS,
      outputSize: 4096,
      errorCode: null,
    };

    expect(toTransformationHistoryItem(success)).toMatchObject({
      type: 'file',
      sourceFormat: 'csv',
      targetFormat: 'json',
      status: 'success',
      outputSize: 4096,
      errorCode: null,
      storageStatus: 'not_requested',
      hasStoredFile: false,
      fileExpiresAt: null,
    });
  });

  it('returns exactly the public fields, never createdAtExact or extra columns', () => {
    // A column selected by mistake must not leak through the projector.
    const rowWithExtras = {
      ...ROW,
      userId: '11111111-2222-4333-8444-555555555555',
      storageKey: 'results/secret.webp',
    } as TransformationHistoryRow;

    expect(
      Object.keys(toTransformationHistoryItem(rowWithExtras)).sort(),
    ).toEqual([
      'createdAt',
      'durationMs',
      'errorCode',
      'fileExpiresAt',
      'hasStoredFile',
      'id',
      'inputSize',
      'outputSize',
      'sourceFormat',
      'status',
      'storageStatus',
      'targetFormat',
      'type',
    ]);
  });
});
