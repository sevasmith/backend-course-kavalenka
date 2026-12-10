import { Module } from '@nestjs/common';

import { TransformationsModule } from '../transformations.module';
import { TextTransformationOperation } from './text-transformation.operation';
import { TextTransformersRegistrar } from './text-transformers.registrar';

/**
 * Text format transformation (2.1): CSV, JSON, XML and YAML.
 *
 * Imports the transformation core (2.0) for its shared `TransformerRegistry`
 * and registers the 12 text directions in it. `TextTransformationOperation`
 * is the text part of `POST /api/convert`; the endpoints come in tasks 11–12.
 */
@Module({
  imports: [TransformationsModule],
  providers: [TextTransformersRegistrar, TextTransformationOperation],
})
export class TextTransformationsModule {}
