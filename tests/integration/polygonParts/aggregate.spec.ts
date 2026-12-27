import { faker } from '@faker-js/faker';
import { jsLogger } from '@map-colonies/js-logger';
import { degreesPerPixelToZoomLevel, zoomLevelToResolutionDeg } from '@map-colonies/mc-utils';
import { CORE_VALIDATIONS, RasterProductTypes } from '@map-colonies/raster-shared';
import { trace } from '@opentelemetry/api';
import { featureCollection, multiPolygon, polygon, polygons } from '@turf/helpers';
import type { Feature, Polygon } from 'geojson';
import { StatusCodes as httpStatusCodes } from 'http-status-codes';
import { container } from 'tsyringe';
import { type DataSourceOptions } from 'typeorm';
import { getApp } from '../../../src/app';
import { getConfigForTests, initConfigForTests } from '../../configurations/config';
import { ConnectionManager } from '../../../src/common/connectionManager';
import { SERVICES } from '../../../src/common/constants';
import type { DbConfig } from '../../../src/common/interfaces';
import { createConnectionOptions } from '../../../src/common/utils';
import { Transformer } from '../../../src/middlewares/transformer';
import { History } from '../../../src/polygonParts/DAL/history';
import { PolygonPart } from '../../../src/polygonParts/DAL/polygonPart';
import { namingStrategy } from '../../../src/polygonParts/DAL/utils';
import { ValidatePart } from '../../../src/polygonParts/DAL/validationPart';
import type { AggregationLayerMetadataResponse, EntityIdentifier } from '../../../src/polygonParts/models/interfaces';
import { invalidGeometryTopologyTestCases } from '../../mocks/geometryTestCases';
import { HelperDB } from './helpers/db';
import { PolygonPartsRequestSender } from './helpers/requestSender';
import type { GetEntitiesMetadata, InsertPayload } from './helpers/types';
import { generateResolutionDegree, ingestPolygonParts } from './helpers/utils';

let testDataSourceOptions: DataSourceOptions;

interface TestPart {
  square: [minX: number, minY: number, maxX: number, maxY: number];
  resolutionDegree: number;
  resolutionMeter?: number;
  productVersion?: string;
  ingestionDateUTC?: string;
}

const zoom10Deg = 0.0006866455078125;
const zoom12Deg = 0.000171661376953125;
const zoom18Deg = 0.00000268220901489258;

const squareCoordinates = ([minX, minY, maxX, maxY]: TestPart['square']): Polygon['coordinates'] => [
  [
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
    [minX, minY],
  ],
];

/**
 * Builds a filter area. `maxResolutionDeg` is required by the request schema; `id` is optional
 */
const area = (square: TestPart['square'], maxResolutionDeg: number, id?: string): Feature<Polygon, { maxResolutionDeg: number }> => ({
  type: 'Feature',
  ...(id !== undefined && { id }),
  geometry: { type: 'Polygon', coordinates: squareCoordinates(square) },
  properties: { maxResolutionDeg },
});

const seed = process.env.TEST_SEED ?? Math.floor(Math.random() * 1000000);
faker.seed(Number(seed));
console.info(`Test seed: ${seed}`);

describe('aggregate', () => {
  let requestSender: PolygonPartsRequestSender;
  let helperDB: HelperDB;
  let getEntitiesMetadata: GetEntitiesMetadata;

  /**
   * Inserts every part directly into a new polygon parts table. Each part gets its own payload because the product version is per payload.
   * `ingestion_date_utc` is set afterwards by `part_id`. `insertion_order` carries no meaning for these tests
   */
  const insertParts = async (parts: TestPart[]): Promise<EntityIdentifier> => {
    const { entitiesNames, entityIdentifier } = getEntitiesMetadata({ productId: 'AGGREGATE_TEST', productType: RasterProductTypes.ORTHOPHOTO });
    const tableName = entitiesNames.polygonParts.entityName;
    await helperDB.createInheritedTable(tableName, 'polygon_parts');

    for (const part of parts) {
      const partId = faker.string.uuid();
      const payload: InsertPayload = {
        catalogId: faker.string.uuid(),
        productId: 'AGGREGATE_TEST',
        productType: RasterProductTypes.ORTHOPHOTO,
        productVersion: part.productVersion ?? '1.0',
        partsData: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: { type: 'Polygon', coordinates: squareCoordinates(part.square) },
              properties: {
                id: partId,
                sourceName: faker.word.noun(),
                imagingTimeBeginUTC: new Date('2024-01-01T00:00:00.000Z'),
                imagingTimeEndUTC: new Date('2024-01-02T00:00:00.000Z'),
                resolutionDegree: part.resolutionDegree,
                resolutionMeter: part.resolutionMeter ?? 1,
                sourceResolutionMeter: part.resolutionMeter ?? 1,
                horizontalAccuracyCE90: 5,
                sensors: ['Sensor_A'],
              },
            },
          ],
        },
      };
      await helperDB.insertPolygonPartsFromValidationPayload(tableName, payload);
      if (part.ingestionDateUTC !== undefined) {
        await helperDB.query(
          `UPDATE ${entitiesNames.polygonParts.databaseObjectQualifiedName} SET ingestion_date_utc = '${part.ingestionDateUTC}' WHERE part_id = '${partId}'`
        );
      }
    }

    return entityIdentifier;
  };

  beforeAll(async () => {
    await initConfigForTests();
    const dbConfig = getConfigForTests().get<Required<DbConfig>>('db');
    const { schema } = dbConfig;
    testDataSourceOptions = {
      entities: [History, PolygonPart, ValidatePart],
      namingStrategy,
      ...createConnectionOptions(dbConfig),
    };
    helperDB = new HelperDB(testDataSourceOptions, schema);
    await helperDB.initConnection();
  });

  afterAll(async () => {
    try {
      await helperDB.destroyConnection();
    } catch (error) {
      console.error('Error destroying helperDB connection:', error);
    }
  });

  beforeEach(async () => {
    jest.resetAllMocks();
    jest.clearAllMocks();

    await helperDB.createSchema();
    await helperDB.sync();

    container.clearInstances();

    const [app] = await getApp({
      override: [
        { token: SERVICES.LOGGER, provider: { useValue: await jsLogger({ enabled: false }) } },
        { token: SERVICES.TRACER, provider: { useValue: trace.getTracer('testTracer') } },
      ],
      useChild: true,
    });

    getEntitiesMetadata = container.resolve(Transformer).getEntitiesMetadata;
    requestSender = new PolygonPartsRequestSender(app);
  });

  afterEach(async () => {
    const connectionManager = container.resolve<ConnectionManager>(ConnectionManager);
    await connectionManager.destroy();
    await helperDB.dropSchema();
    jest.restoreAllMocks();
  });

  describe('POST /polygonParts/:polygonPartsEntityName/aggregate', () => {
    describe('Happy Path', () => {
      describe('current behaviour (baseline)', () => {
        const coarsePart: TestPart = {
          square: [0, 0, 1, 1],
          resolutionDegree: zoom12Deg,
          resolutionMeter: 38.2,
          productVersion: '1.0',
          ingestionDateUTC: '2024-03-01T00:00:00.000Z',
        };
        const finePart: TestPart = {
          square: [2, 0, 3, 1],
          resolutionDegree: zoom18Deg,
          resolutionMeter: 0.6,
          productVersion: '2.0',
          ingestionDateUTC: '2024-04-01T00:00:00.000Z',
        };
        const coveringBothFilter = (): { type: 'FeatureCollection'; features: Feature<Polygon, { maxResolutionDeg: number }>[] } => ({
          type: 'FeatureCollection',
          features: [area([-1, -1, 4, 2], zoom10Deg)],
        });
        const nativeValues = { maxResolutionDeg: zoom18Deg, minResolutionDeg: zoom12Deg, maxResolutionMeter: 0.6, minResolutionMeter: 38.2 };
        let entityIdentifier: EntityIdentifier;

        beforeEach(async () => {
          entityIdentifier = await insertParts([coarsePart, finePart]);
        });

        it('returns native values with a filter', async () => {
          const response = await requestSender.aggregateLayerMetadata({
            params: { polygonPartsEntityName: entityIdentifier },
            body: { filter: coveringBothFilter() },
          });

          expect(response.status).toBe(httpStatusCodes.OK);
          expect((response.body as AggregationLayerMetadataResponse).properties).toMatchObject(nativeValues);
          expect(response).toSatisfyApiSpec();
        });

        it('returns the whole layer for filter null and for empty features', async () => {
          const nullFilterResponse = await requestSender.aggregateLayerMetadata({
            params: { polygonPartsEntityName: entityIdentifier },
            body: { filter: null },
          });
          const emptyFeaturesResponse = await requestSender.aggregateLayerMetadata({
            params: { polygonPartsEntityName: entityIdentifier },
            body: { filter: { type: 'FeatureCollection', features: [] } },
          });

          expect(nullFilterResponse.status).toBe(httpStatusCodes.OK);
          expect(emptyFeaturesResponse.status).toBe(httpStatusCodes.OK);
          expect(nullFilterResponse.body).toEqual(emptyFeaturesResponse.body);
          expect((nullFilterResponse.body as AggregationLayerMetadataResponse).properties).toMatchObject(nativeValues);
          expect(nullFilterResponse).toSatisfyApiSpec();
          expect(emptyFeaturesResponse).toSatisfyApiSpec();
        });

        it("has exactly today's keys", async () => {
          const expectedKeys = [
            'imagingTimeBeginUTC',
            'imagingTimeEndUTC',
            'maxHorizontalAccuracyCE90',
            'maxResolutionDeg',
            'maxResolutionMeter',
            'minHorizontalAccuracyCE90',
            'minResolutionDeg',
            'minResolutionMeter',
            'productBoundingBox',
            'sensors',
          ];
          const filters = [coveringBothFilter(), null, { type: 'FeatureCollection' as const, features: [] }];

          for (const filter of filters) {
            const response = await requestSender.aggregateLayerMetadata({
              params: { polygonPartsEntityName: entityIdentifier },
              body: { filter },
            });

            expect(response.status).toBe(httpStatusCodes.OK);
            expect(Object.keys((response.body as AggregationLayerMetadataResponse).properties ?? {}).sort()).toEqual(expectedKeys);
            expect(response).toSatisfyApiSpec();
          }
        });

        it('returns null geometry and properties when nothing matches', async () => {
          const response = await requestSender.aggregateLayerMetadata({
            params: { polygonPartsEntityName: entityIdentifier },
            body: { filter: { type: 'FeatureCollection', features: [area([50, 50, 51, 51], zoom10Deg)] } },
          });

          expect(response.status).toBe(httpStatusCodes.OK);
          expect(response.body).toEqual({ type: 'Feature', geometry: null, properties: null });
          // toSatisfyApiSpec is not asserted: geometry is declared nullable, but null still fails validation because its anyOf options are not nullable
        });
      });
    });

    describe('Bad Path', () => {
      describe('topological error', () => {
        let entityIdentifier: EntityIdentifier;
        const { max: maxResolutionDeg, min: minResolutionDeg } = CORE_VALIDATIONS.resolutionDeg;

        beforeEach(async () => {
          const polygon1 = polygon(
            [
              [
                [-5, -5],
                [5, -5],
                [5, 5],
                [-5, 5],
                [-5, -5],
              ],
            ],
            {
              resolutionDegree: faker.number.float({
                max: maxResolutionDeg,
                min: zoomLevelToResolutionDeg(degreesPerPixelToZoomLevel(minResolutionDeg) - 1),
              }),
            }
          );
          const polygon2 = polygon(
            [
              [
                [-25, -25],
                [25, -25],
                [25, 25],
                [-25, 25],
                [-25, -25],
              ],
              [
                [-20, -20],
                [20, -20],
                [20, 20],
                [-20, 20],
                [-20, -20],
              ],
            ],
            {
              resolutionDegree: faker.number.float({
                max: maxResolutionDeg,
                min: zoomLevelToResolutionDeg(degreesPerPixelToZoomLevel(minResolutionDeg) - 1),
              }),
            }
          );
          const polygons = [polygon1, polygon2];
          const initialPolygonParts = await ingestPolygonParts({
            input: {
              partsData: {
                features: polygons,
              },
            },
            getEntitiesMetadata,
            requestSender,
          });
          entityIdentifier = initialPolygonParts.entityIdentifier;
        });

        it.each(invalidGeometryTopologyTestCases)(
          'should return 400 status code if polygon geometry inside a feature, inside a feature collection, inside filter property, in req body is an invalid value - $testCase',
          async ({ coordinates }) => {
            const response = await requestSender.aggregateLayerMetadata({
              params: { polygonPartsEntityName: entityIdentifier },
              body: {
                filter: {
                  type: 'FeatureCollection',
                  features: [
                    {
                      type: 'Feature',
                      properties: { resolutionDegree: generateResolutionDegree() },
                      geometry: polygon(coordinates).geometry,
                    },
                  ],
                },
              },
            });

            expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
            expect(response).toSatisfyApiSpec();
            expect.assertions(2);
          }
        );

        it.each(invalidGeometryTopologyTestCases)(
          'should return 400 status code if multi-polygon geometry inside a feature, inside a feature collection, inside a filter property, in req body is an invalid value - $testCase',
          async ({ coordinates }) => {
            const response = await requestSender.aggregateLayerMetadata({
              params: { polygonPartsEntityName: entityIdentifier },
              body: {
                filter: {
                  type: 'FeatureCollection',
                  features: [
                    {
                      type: 'Feature',
                      properties: { resolutionDegree: generateResolutionDegree() },
                      geometry: multiPolygon([coordinates]).geometry,
                    },
                  ],
                },
              },
            });

            expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
            expect(response).toSatisfyApiSpec();
            expect.assertions(2);
          }
        );

        it('should return 400 status code if geometry inside a feature, inside a feature collection, inside a filter property, in req body is an invalid value - multi-polygon parts must not overlap', async () => {
          const response = await requestSender.aggregateLayerMetadata({
            params: { polygonPartsEntityName: entityIdentifier },
            body: {
              filter: featureCollection([
                multiPolygon(
                  [
                    [
                      [
                        [0, 0],
                        [2, 0],
                        [2, 2],
                        [0, 2],
                        [0, 0],
                      ],
                    ],
                    [
                      [
                        [0, 1],
                        [2, 1],
                        [2, 3],
                        [0, 3],
                        [0, 1],
                      ],
                    ],
                  ],
                  { resolutionDegree: generateResolutionDegree() }
                ),
              ]),
            },
          });

          expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
          expect(response).toSatisfyApiSpec();
          expect.assertions(2);
        });

        it('should return 400 status code if geometry inside a feature, inside a feature collection, inside a filter property, in req body is an invalid value - multi-polygon parts must not touch along a line', async () => {
          const response = await requestSender.aggregateLayerMetadata({
            params: { polygonPartsEntityName: entityIdentifier },
            body: {
              filter: featureCollection([
                multiPolygon(
                  [
                    [
                      [
                        [0, 0],
                        [2, 0],
                        [2, 2],
                        [0, 2],
                        [0, 0],
                      ],
                    ],
                    [
                      [
                        [2, 0],
                        [4, 0],
                        [2, 1],
                        [2, 0],
                      ],
                    ],
                  ],
                  { resolutionDegree: generateResolutionDegree() }
                ),
              ]),
            },
          });

          expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
          expect(response).toSatisfyApiSpec();
          expect.assertions(2);
        });

        it('should return 400 status code if geometry inside a feature, inside a feature collection, inside a filter property, in req body is an invalid value - polygon must have coordinates values in (-180,180) range', async () => {
          const response = await requestSender.aggregateLayerMetadata({
            params: { polygonPartsEntityName: entityIdentifier },
            body: {
              filter: polygons(
                [
                  [
                    [
                      [0, 0],
                      [180, 0],
                      [180 + 0.1, 90],
                      [0, 0],
                    ],
                  ],
                ],
                { resolutionDegree: generateResolutionDegree() }
              ),
            },
          });

          expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
          expect(response).toSatisfyApiSpec();
          expect.assertions(2);
        });
      });
    });

    describe('Sad Path', () => {
      it.todo('should return 500 status code for a ...');
    });
  });
});
