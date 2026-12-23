import { isISO8601, ValidateBy } from 'class-validator';

/** A whole date-time with its zone: without one, it would be read as local. */
export function isInstant(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) &&
    isISO8601(value, { strict: true }) &&
    !Number.isNaN(Date.parse(value))
  );
}

export function IsInstant() {
  return ValidateBy({
    name: 'isInstant',
    validator: {
      validate: isInstant,
      defaultMessage: (args) =>
        `${args?.property} must be an ISO 8601 date-time with its time zone`,
    },
  });
}

export class ChangesQueryDto {
  @IsInstant()
  since!: string;
}
