import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';

/**
 * Single, app-wide PrismaClient. Listing PrismaService in each feature module's
 * `providers` would create one client (and one connection pool) per module.
 */
@Global()
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class PrismaModule {}
