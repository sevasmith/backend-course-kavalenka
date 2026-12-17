import { Module } from '@nestjs/common';

import { TransformationsModule } from '../transformations.module';
import { ImageTransformationOperation } from './image-transformation.operation';
import { ImageTransformationsController } from './image-transformations.controller';
import { ImageTransformersRegistrar } from './image-transformers.registrar';

/**
 * Image transformation (2.2): PNG ↔ JPEG and SVG → PNG or JPEG.
 *
 * Imports the transformation core (2.0) for its shared `TransformerRegistry`
 * and registers the four image directions in it.
 * `ImageTransformationOperation` is the image part of
 * `POST /api/images/convert`; `ImageTransformationsController` serves it and
 * `GET /api/images/convert/formats`.
 */
@Module({
  imports: [TransformationsModule],
  controllers: [ImageTransformationsController],
  providers: [ImageTransformersRegistrar, ImageTransformationOperation],
})
export class ImageTransformationsModule {}
