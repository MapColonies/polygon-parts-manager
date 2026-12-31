import { faker } from '@faker-js/faker';
import { zoomLevelToResolutionDeg, zoomLevelToResolutionMeter } from '@map-colonies/mc-utils';
import type { AggregationFeature } from '@map-colonies/raster-shared';
import { polygon } from '@turf/helpers';
import type { Feature, Polygon } from 'geojson';
import type { EntityIdentifier } from '../../../../src/polygonParts/models/interfaces';
import type { HelperDB } from './db';
import type { GetEntitiesMetadata } from './types';
import { generatePolygonPartsPayload } from './utils';

type ResolutionProperties = Pick<
  NonNullable<AggregationFeature['properties']>,
  'maxResolutionDeg' | 'maxResolutionMeter' | 'minResolutionDeg' | 'minResolutionMeter'
>;

const zoomToMeter = (zoom: number): number => zoomLevelToResolutionMeter(zoom) as number;

export type Square = [minX: number, minY: number, maxX: number, maxY: number];

export type RequestArea = Feature<Polygon, { maxResolutionDeg: number; minResolutionDeg: number }>;

export interface TestPart {
  square: Square;
  zoom: number;
  resolutionMeter?: number;
  productVersion?: string;
  ingestionDateUTC?: Date;
}

export const zoomToDeg = (zoom: number): number => zoomLevelToResolutionDeg(zoom) as number;

export const squarePolygon = <P extends object>([minX, minY, maxX, maxY]: Square, properties: P): Feature<Polygon, P> =>
  polygon(
    [
      [
        [minX, minY],
        [maxX, minY],
        [maxX, maxY],
        [minX, maxY],
        [minX, minY],
      ],
    ],
    properties
  );

/**
 * Builds a filter feature that requests the given zoom levels over a square
 */
export const requestArea = (square: Square, { maxZoom, minZoom = 0 }: { maxZoom: number; minZoom?: number }): RequestArea =>
  squarePolygon(square, { maxResolutionDeg: zoomToDeg(maxZoom), minResolutionDeg: zoomToDeg(minZoom) });

/**
 * Expected resolution properties: "max" is the best (finest) delivered zoom level and "min" is the worst (coarsest)
 */
export const deliveredResolution = ({ bestZoom, worstZoom }: { bestZoom: number; worstZoom: number }): ResolutionProperties => ({
  maxResolutionDeg: zoomToDeg(bestZoom),
  maxResolutionMeter: zoomToMeter(bestZoom),
  minResolutionDeg: zoomToDeg(worstZoom),
  minResolutionMeter: zoomToMeter(worstZoom),
});

/**
 * Inserts the parts directly into a new polygon parts table. The default stored meters differ from every zoom table value
 */
export const insertPolygonParts = async ({
  parts,
  helperDB,
  getEntitiesMetadata,
}: {
  parts: TestPart[];
  helperDB: HelperDB;
  getEntitiesMetadata: GetEntitiesMetadata;
}): Promise<EntityIdentifier> => {
  const { productId, productType } = generatePolygonPartsPayload();
  const { entitiesNames, entityIdentifier } = getEntitiesMetadata({ productId, productType });
  const { entityName, databaseObjectQualifiedName } = entitiesNames.polygonParts;
  await helperDB.createInheritedTable(entityName, 'polygon_parts');

  for (const { square, zoom, resolutionMeter = 1, productVersion = '1.0', ingestionDateUTC = new Date('2024-01-01') } of parts) {
    const part = squarePolygon(square, { id: faker.string.uuid(), resolutionDegree: zoomToDeg(zoom), resolutionMeter });
    const payload = generatePolygonPartsPayload({ productId, productType, productVersion, partsData: { features: [part] } });
    await helperDB.insertPolygonPartsFromValidationPayload(entityName, payload);
    await helperDB.query(
      `UPDATE ${databaseObjectQualifiedName} SET ingestion_date_utc = '${ingestionDateUTC.toISOString()}' WHERE part_id = '${part.properties.id}'`
    );
  }

  return entityIdentifier;
};
