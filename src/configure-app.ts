import { BadRequestException, INestApplication, ValidationPipe } from '@nestjs/common';

export function configureApp(app: INestApplication) {
  app.enableCors();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      exceptionFactory: (errors) =>
        new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          errors: errors.map((error) => ({
            field: error.property,
            constraints: error.constraints ?? {},
          })),
        }),
    }),
  );

  return app;
}
