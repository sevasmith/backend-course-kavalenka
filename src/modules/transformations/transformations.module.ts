import { Module } from '@nestjs/common';

import { TransformerRegistry } from './transformer.registry';

/**
 * The transformation core (2.0). The text (2.1) and image (2.2) modules
 * import it and register their transformers in the shared registry. Nest
 * creates one instance of a module, so all importers share the registry.
 */
@Module({
  providers: [TransformerRegistry],
  exports: [TransformerRegistry],
})
export class TransformationsModule {}
