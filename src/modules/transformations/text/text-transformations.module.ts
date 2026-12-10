import { Module } from '@nestjs/common';

import { TransformationsModule } from '../transformations.module';
import { TextTransformersRegistrar } from './text-transformers.registrar';

/**
 * Text format transformation (2.1): CSV, JSON, XML and YAML.
 *
 * Imports the transformation core (2.0) for its shared `TransformerRegistry`
 * and registers the 12 text directions in it. The endpoints
 * (`POST /api/convert`, `GET /api/convert/formats`) come in tasks 10–12.
 */
@Module({
  imports: [TransformationsModule],
  providers: [TextTransformersRegistrar],
})
export class TextTransformationsModule {}
