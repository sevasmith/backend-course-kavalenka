import {
  TransformationStatus,
  TransformationStorageStatus,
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
  storageStatus: TransformationStorageStatus.NOT_REQUESTED,
  storedFileUntil: null,
};

describe('toTransformationHistoryItem', () => {
  it('copies the metadata of a row without a saved file', () => {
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

  it.each([
    [TransformationStorageStatus.NOT_REQUESTED, null, false, null],
    [TransformationStorageStatus.PENDING, null, false, null],
    [
      TransformationStorageStatus.AVAILABLE,
      new Date('2027-03-01T09:00:00.000Z'),
      true,
      '2027-03-01T09:00:00.000Z',
    ],
    [TransformationStorageStatus.ERROR, null, false, null],
  ])(
    'maps the save state %s',
    (storageStatus, storedFileUntil, hasStoredFile, fileExpiresAt) => {
      expect(
        toTransformationHistoryItem({ ...ROW, storageStatus, storedFileUntil }),
      ).toMatchObject({ storageStatus, hasStoredFile, fileExpiresAt });
    },
  );

  it('returns exactly the public fields, never createdAtExact or extra columns', () => {
    // A column selected by mistake must not leak through the projector.
    const rowWithExtras = {
      ...ROW,
      userId: '11111111-2222-4333-8444-555555555555',
      storedFileKey: 'transformations/secret',
      storageErrorCode: 'copy_missing',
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
