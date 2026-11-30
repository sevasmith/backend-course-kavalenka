import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { StorageModule } from '@/core/storage/storage.module';
import { RbacModule } from '@/modules/rbac/rbac.module';
import { User } from './user.entity';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([User]),
    // The ownership check ("own data or `users@read_any`") for the routes.
    RbacModule,
    // The photo route reads objects through the `StorageAdapter`.
    StorageModule,
  ],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
