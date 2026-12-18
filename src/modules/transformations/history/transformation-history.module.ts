import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { UsersModule } from '@/modules/users/users.module';
import { Transformation } from '../transformation.entity';
import { TransformationsModule } from '../transformations.module';
import { TransformationsReadinessModule } from '../transformations-readiness.module';
import { AdminTransformationHistoryController } from './admin-transformation-history.controller';
import { TransformationHistoryCursorCodec } from './transformation-history-cursor';
import { TransformationHistoryController } from './transformation-history.controller';
import { TransformationHistoryService } from './transformation-history.service';

/**
 * Viewing the transformation history (2.3).
 *
 * - `TransformationsModule` gives the shared `TransformerRegistry`: the
 *   query pipe checks `sourceFormat` / `targetFormat` against it.
 * - `TransformationsReadinessModule` gives the cursor key ring. It is the
 *   same instance the readiness check reads, so "ready" means the keys
 *   this module signs with are ready.
 * - `UsersModule` gives `UsersService`: the admin route looks up its
 *   target user (404).
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Transformation]),
    TransformationsModule,
    TransformationsReadinessModule,
    UsersModule,
  ],
  controllers: [
    TransformationHistoryController,
    AdminTransformationHistoryController,
  ],
  providers: [TransformationHistoryCursorCodec, TransformationHistoryService],
})
export class TransformationHistoryModule {}
