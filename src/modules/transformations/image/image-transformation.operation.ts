import { Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { TransformationErrors } from '../transformation-errors';
import { saveFlagOf } from '../transformation-fields';
import type {
  PreparedTransformation,
  ReceivedUpload,
  TransformationOperation,
} from '../transformation.service';
import { TransformationType } from '../transformation.types';
import type { TransformationUploadRules } from '../transformation-upload';
import {
  type ImageParams,
  type ImageTargetFormat,
  parseImageOptions,
} from './image-options';
import {
  detectImageSourceFormat,
  type ImageInputLimits,
  type ImageSourceFormat,
} from './image-source-format';

/** The text fields `POST /api/images/convert` accepts; any other → 400. */
export type ImageField = 'targetFormat' | 'options' | 'save';
const IMAGE_FIELDS: readonly ImageField[] = ['targetFormat', 'options', 'save'];

/**
 * The image part of `POST /api/images/convert` (2.2, plan task 9): what the
 * common flow (2.0) can't know about images. It checks the request and
 * decides the direction; reading the picture is the transformer's job.
 *
 * | Check, in this order                             | Error |
 * | ------------------------------------------------ | ----- |
 * | a field other than `targetFormat`, `options`, `save` | 400 (upload reader) |
 * | extension, MIME and signature agree              | 415   |
 * | the file fits its own format's limit             | 413   |
 * | `targetFormat` missing or empty                  | 400   |
 * | `targetFormat` not `png/jpeg`, or the same as the source | 415 |
 * | `options` invalid for this direction             | 400   |
 * | `save` not `true` or `false`                     | 400   |
 *
 * The direction comes before `options`, because it decides which options
 * exist: an unsupported pair is a 415 whatever its options are.
 *
 * All of these run before the library, so a refused request gets no
 * history row (2.0: only attempts that reached the library are recorded).
 */
@Injectable()
export class ImageTransformationOperation implements TransformationOperation<
  ImageField,
  ImageParams
> {
  readonly type = TransformationType.IMAGE;
  readonly upload: TransformationUploadRules<ImageField>;
  readonly maxOutputBytes: number;
  private readonly maxInputBytes: ImageInputLimits;

  constructor(config: ConfigService) {
    this.maxInputBytes = {
      png: config.get('TRANSFORMATION_IMAGE_PNG_MAX_BYTES'),
      jpeg: config.get('TRANSFORMATION_IMAGE_JPEG_MAX_BYTES'),
      svg: config.get('TRANSFORMATION_IMAGE_SVG_MAX_BYTES'),
    };
    this.upload = {
      // The format is known only after the upload started, so the reader
      // stops at the largest of the three limits and
      // `detectImageSourceFormat` checks the exact one.
      maxFileBytes: Math.max(...Object.values(this.maxInputBytes)),
      fields: IMAGE_FIELDS,
    };
    this.maxOutputBytes = config.get('TRANSFORMATION_IMAGE_RESULT_MAX_BYTES');
  }

  async prepare({
    upload,
    inputPath,
  }: ReceivedUpload<ImageField>): Promise<PreparedTransformation<ImageParams>> {
    const source = await detectImageSourceFormat(
      { upload, inputPath },
      this.maxInputBytes,
    );
    const target = targetFormatOf(upload.fields.targetFormat, source);

    return {
      source,
      target,
      params: parseImageOptions(upload.fields.options, source, target),
      save: saveFlagOf(upload.fields.save),
    };
  }
}

/**
 * The same format twice (`png → png`) is a **415** here, an unsupported
 * direction (§1.2), while the text endpoint answers 400 (Note 6 of the
 * 2.2 plan).
 */
function targetFormatOf(
  value: string | undefined,
  source: ImageSourceFormat,
): ImageTargetFormat {
  if (value === undefined || value === '') {
    throw TransformationErrors.badRequest('targetFormat is required');
  }
  if (value !== 'png' && value !== 'jpeg') {
    throw TransformationErrors.unsupportedMediaType(
      'targetFormat must be png or jpeg',
    );
  }
  if (value === source) {
    throw TransformationErrors.unsupportedDirection();
  }
  return value;
}
