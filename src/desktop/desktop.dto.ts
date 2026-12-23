import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString } from 'class-validator';

export const DESKTOP_RELEASE_CHANNELS = ['stable'] as const;
export type DesktopReleaseChannel = (typeof DESKTOP_RELEASE_CHANNELS)[number];

/** Which update manifests the response carries; `all` is what shipped clients read. */
export const DESKTOP_RELEASE_MANIFESTS = [
  'all',
  'win64',
  'linuxX64',
  'none',
] as const;
export type DesktopReleaseManifestSelection =
  (typeof DESKTOP_RELEASE_MANIFESTS)[number];

export class DesktopReleaseQueryDto {
  @IsOptional()
  @IsString()
  @IsIn(DESKTOP_RELEASE_CHANNELS)
  channel: DesktopReleaseChannel = 'stable';

  @IsOptional()
  @IsString()
  @IsIn(DESKTOP_RELEASE_MANIFESTS)
  manifests: DesktopReleaseManifestSelection = 'all';
}

export class DesktopReleaseAssetDto {
  @ApiProperty()
  fileName!: string;

  @ApiProperty()
  size!: number;

  @ApiProperty()
  sha256!: string;

  @ApiProperty({ type: [String] })
  urls!: string[];
}

export class DesktopReleaseAppImageAssetDto extends DesktopReleaseAssetDto {
  @ApiProperty({ type: String, nullable: true })
  zsyncUrl!: string | null;
}

export class DesktopReleaseAssetsDto {
  @ApiProperty({ type: DesktopReleaseAssetDto, nullable: true })
  windowsInstaller!: DesktopReleaseAssetDto | null;

  @ApiProperty({ type: DesktopReleaseAssetDto, nullable: true })
  windowsPortable!: DesktopReleaseAssetDto | null;

  @ApiProperty({ type: DesktopReleaseAppImageAssetDto, nullable: true })
  linuxAppImage!: DesktopReleaseAppImageAssetDto | null;

  @ApiProperty({ type: DesktopReleaseAssetDto, nullable: true })
  linuxDeb!: DesktopReleaseAssetDto | null;
}

export class DesktopReleaseManifestDto {
  @ApiProperty()
  url!: string;

  @ApiProperty()
  sha256!: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    description:
      'Envolvente JSON firmada del manifiesto de actualización (verbatim), o null si no se pudo incorporar.',
  })
  envelope!: Record<string, unknown> | null;
}

export class DesktopReleaseManifestsDto {
  @ApiProperty({ type: DesktopReleaseManifestDto, nullable: true })
  win64!: DesktopReleaseManifestDto | null;

  @ApiProperty({ type: DesktopReleaseManifestDto, nullable: true })
  linuxX64!: DesktopReleaseManifestDto | null;
}

export class DesktopReleaseDto {
  @ApiProperty()
  version!: string;

  @ApiProperty()
  tag!: string;

  @ApiProperty()
  channel!: string;

  @ApiProperty({ format: 'date-time' })
  publishedAt!: string;

  @ApiProperty()
  notes!: string;

  @ApiProperty()
  releaseUrl!: string;

  @ApiProperty()
  paused!: boolean;

  @ApiProperty({ type: String, nullable: true })
  minSupportedVersion!: string | null;

  @ApiProperty({ type: DesktopReleaseAssetsDto })
  assets!: DesktopReleaseAssetsDto;

  @ApiProperty({ type: DesktopReleaseManifestsDto })
  manifests!: DesktopReleaseManifestsDto;
}

export class DesktopReleaseResponseDto {
  @ApiProperty({ type: DesktopReleaseDto })
  data!: DesktopReleaseDto;
}
