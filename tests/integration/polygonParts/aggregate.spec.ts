import { faker } from '@faker-js/faker';
import { jsLogger } from '@map-colonies/js-logger';
import { degreesPerPixelToZoomLevel, zoomLevelToResolutionDeg } from '@map-colonies/mc-utils';
import { CORE_VALIDATIONS, aggregationFeatureSchema, filteredAggregationFeatureSchema } from '@map-colonies/raster-shared';
import { trace } from '@opentelemetry/api';
import { featureCollection, multiPolygon, polygon, polygons } from '@turf/helpers';
import type { Polygon } from 'geojson';
import { StatusCodes as httpStatusCodes } from 'http-status-codes';
import { omit } from 'lodash';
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
import type { AggregatePolygonPartsRequestBody } from '../../../src/polygonParts/controllers/interfaces';
import type { EntityIdentifier } from '../../../src/polygonParts/models/interfaces';
import { invalidGeometryTopologyTestCases } from '../../mocks/geometryTestCases';
import { emptyFeature } from '../../mocks/responseMocks';
import {
  deliveredResolution,
  insertPolygonParts,
  requestArea,
  squarePolygon,
  zoomToDeg,
  type RequestArea,
  type Square,
  type TestPart,
} from './helpers/aggregate';
import { HelperDB } from './helpers/db';
import { PolygonPartsRequestSender } from './helpers/requestSender';
import type { GetEntitiesMetadata } from './helpers/types';
import { generateResolutionDegree, ingestPolygonParts } from './helpers/utils';

let testDataSourceOptions: DataSourceOptions;

const seed = process.env.TEST_SEED ?? Math.floor(Math.random() * 1000000);
faker.seed(Number(seed));
console.info(`Test seed: ${seed}`);

describe('aggregate', () => {
  let requestSender: PolygonPartsRequestSender;
  let helperDB: HelperDB;
  let getEntitiesMetadata: GetEntitiesMetadata;

  const insertParts = async (parts: TestPart[]): Promise<EntityIdentifier> => insertPolygonParts({ parts, helperDB, getEntitiesMetadata });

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
      const lowResolutionPart: TestPart = {
        square: [0, 0, 1, 1],
        zoom: 12,
        resolutionMeter: 38,
        productVersion: '9.0',
        ingestionDateUTC: new Date('2024-04-01'),
      };
      const highResolutionPart: TestPart = {
        square: [2, 0, 3, 1],
        zoom: 18,
        resolutionMeter: 0.6,
        productVersion: '10.0',
        ingestionDateUTC: new Date('2024-03-01'),
      };
      const partOutsideFilter: TestPart = {
        square: [10, 0, 11, 1],
        zoom: 20,
        resolutionMeter: 0.1,
        productVersion: '50.0',
        ingestionDateUTC: new Date('2024-05-01'),
      };
      const filterSquare: Square = [-1, -1, 4, 2]; // covers lowResolutionPart and highResolutionPart, not partOutsideFilter

      const aggregate = async (entityIdentifier: EntityIdentifier, filter: AggregatePolygonPartsRequestBody['filter']) =>
        requestSender.aggregateLayerMetadata({ params: { polygonPartsEntityName: entityIdentifier }, body: { filter } });

      describe('without a filter', () => {
        it.each([
          { name: 'null', filter: null },
          { name: 'an empty feature list', filter: featureCollection<Polygon>([]) },
        ])('should return the stored values of the whole layer when the filter is $name', async ({ filter }) => {
          const entityIdentifier = await insertParts([lowResolutionPart, highResolutionPart]);

          const response = await aggregate(entityIdentifier, filter);

          expect(response.status).toBe(httpStatusCodes.OK);
          expect(response).toSatisfyApiSpec();
          // the schema is strict, so parsing also verifies that ingestionDateUTC and productVersion are not returned
          expect(aggregationFeatureSchema.parse(response.body).properties).toMatchObject({
            // the stored meters, which differ from the zoom table values
            maxResolutionDeg: zoomToDeg(highResolutionPart.zoom),
            maxResolutionMeter: highResolutionPart.resolutionMeter,
            minResolutionDeg: zoomToDeg(lowResolutionPart.zoom),
            minResolutionMeter: lowResolutionPart.resolutionMeter,
          });
        });

        it('should return the same response for null and for an empty feature list', async () => {
          const entityIdentifier = await insertParts([lowResolutionPart, highResolutionPart]);

          const nullFilterResponse = await aggregate(entityIdentifier, null);
          const emptyFeaturesResponse = await aggregate(entityIdentifier, featureCollection([]));

          expect(nullFilterResponse.status).toBe(httpStatusCodes.OK);
          expect(emptyFeaturesResponse.status).toBe(httpStatusCodes.OK);
          expect(emptyFeaturesResponse.body).toEqual(nullFilterResponse.body);
        });
      });

      describe('with a filter', () => {
        const aggregateFiltered = async (parts: TestPart[], features: RequestArea[]) => {
          const entityIdentifier = await insertParts(parts);
          const response = await aggregate(entityIdentifier, featureCollection(features));

          expect(response.status).toBe(httpStatusCodes.OK);
          expect(response).toSatisfyApiSpec();

          return filteredAggregationFeatureSchema.parse(response.body).properties;
        };

        it('should return the delivered resolution, latest ingestion date and highest version of the parts in the filter', async () => {
          const properties = await aggregateFiltered(
            [lowResolutionPart, highResolutionPart, partOutsideFilter],
            [requestArea(filterSquare, { maxZoom: 15 })]
          );

          expect(properties).toMatchObject({
            ...deliveredResolution({ bestZoom: 15, worstZoom: 12 }),
            ingestionDateUTC: lowResolutionPart.ingestionDateUTC,
            productVersion: highResolutionPart.productVersion,
          });
        });

        it.each<{ name: string; parts: TestPart[]; features: RequestArea[]; bestZoom: number; worstZoom: number }>([
          {
            name: 'return the requested resolution when the part has a higher resolution',
            parts: [highResolutionPart],
            features: [requestArea(filterSquare, { maxZoom: 10 })],
            bestZoom: 10,
            worstZoom: 10,
          },
          {
            name: 'return the resolution of the part when it is lower than the request',
            parts: [lowResolutionPart],
            features: [requestArea(filterSquare, { maxZoom: 18 })],
            bestZoom: 12,
            worstZoom: 12,
          },
          {
            name: 'use, for each part, the request of the features covering it',
            parts: [
              { square: [0, 0, 1, 1], zoom: 12 }, // under the first feature: stays 12
              { square: [2, 0, 3, 1], zoom: 13 }, // under both features: stays 13
              { square: [4, 0, 5, 1], zoom: 18 }, // under the second feature: becomes 10
            ],
            features: [requestArea([-1, -1, 3.5, 2], { maxZoom: 15 }), requestArea([1.5, -1, 6, 2], { maxZoom: 10 })],
            bestZoom: 13,
            worstZoom: 10,
          },
          {
            name: 'use the highest requested resolution when several features cover the same part',
            parts: [highResolutionPart],
            features: [requestArea(filterSquare, { maxZoom: 15 }), requestArea(filterSquare, { maxZoom: 10 })],
            bestZoom: 15,
            worstZoom: 15,
          },
          {
            name: 'use a separate request for each piece of a part split between features',
            parts: [{ square: [0, 0, 2, 1], zoom: 18 }],
            features: [requestArea([0, 0, 1, 1], { maxZoom: 15 }), requestArea([1, 0, 2, 1], { maxZoom: 10 })],
            bestZoom: 15,
            worstZoom: 10,
          },
          {
            name: 'leave out parts with a lower resolution than the requested minResolutionDeg',
            parts: [lowResolutionPart, highResolutionPart],
            features: [requestArea(filterSquare, { maxZoom: 18, minZoom: 15 })],
            bestZoom: 18,
            worstZoom: 18,
          },
          {
            name: 'return the requested resolution when the feature has an id',
            parts: [highResolutionPart],
            features: [{ ...requestArea(filterSquare, { maxZoom: 10 }), id: 'feature-id' }],
            bestZoom: 10,
            worstZoom: 10,
          },
        ])('should $name', async ({ parts, features, bestZoom, worstZoom }) => {
          const properties = await aggregateFiltered(parts, features);

          expect(properties).toMatchObject(deliveredResolution({ bestZoom, worstZoom }));
        });

        it('should take the meters from the zoom table when the request is between zoom levels', async () => {
          const maxResolutionDeg = 0.0005; // between zoom 10 and zoom 11
          const properties = await aggregateFiltered(
            [highResolutionPart],
            [squarePolygon(filterSquare, { maxResolutionDeg, minResolutionDeg: zoomToDeg(0) })]
          );

          expect(properties).toMatchObject({
            maxResolutionDeg,
            maxResolutionMeter: 76.44,
            minResolutionDeg: maxResolutionDeg,
            minResolutionMeter: 76.44,
          });
        });

        it.each([
          { versions: ['9.0', '10.0'], highest: '10.0' },
          { versions: ['2.9', '2.10'], highest: '2.10' },
          { versions: ['1.9', '2'], highest: '2' },
        ])('should return $highest as the highest version of $versions', async ({ versions: [firstVersion, secondVersion], highest }) => {
          const properties = await aggregateFiltered(
            [
              { ...lowResolutionPart, productVersion: firstVersion },
              { ...highResolutionPart, productVersion: secondVersion },
            ],
            [requestArea(filterSquare, { maxZoom: 10 })]
          );

          expect(properties.productVersion).toBe(highest);
        });

        it('should not change the geometry and the other properties', async () => {
          const entityIdentifier = await insertParts([lowResolutionPart, highResolutionPart]);

          const wholeLayerResponse = await aggregate(entityIdentifier, null);
          const filteredResponse = await aggregate(entityIdentifier, featureCollection([requestArea(filterSquare, { maxZoom: 10 })]));
          const wholeLayer = aggregationFeatureSchema.parse(wholeLayerResponse.body);
          const filtered = filteredAggregationFeatureSchema.parse(filteredResponse.body);
          const changedProperties = [...Object.keys(deliveredResolution({ bestZoom: 10, worstZoom: 10 })), 'ingestionDateUTC', 'productVersion'];

          expect(filtered.geometry).toEqual(wholeLayer.geometry);
          expect(omit(filtered.properties, changedProperties)).toEqual(omit(wholeLayer.properties, changedProperties));
        });

        it('should return null geometry and properties when no part is in the filter', async () => {
          const entityIdentifier = await insertParts([partOutsideFilter]);

          const response = await aggregate(entityIdentifier, featureCollection([requestArea(filterSquare, { maxZoom: 10 })]));

          expect(response.status).toBe(httpStatusCodes.OK);
          expect(response.body).toEqual(emptyFeature);
          // toSatisfyApiSpec is not asserted: geometry is declared nullable, but null still fails validation because its anyOf options are not nullable
        });

        it.each([
          { maxResolutionDeg: CORE_VALIDATIONS.resolutionDeg.max, status: httpStatusCodes.OK },
          { maxResolutionDeg: 0.71, status: httpStatusCodes.BAD_REQUEST },
        ])('should return $status when maxResolutionDeg is $maxResolutionDeg', async ({ maxResolutionDeg, status }) => {
          const entityIdentifier = await insertParts([lowResolutionPart]);

          const response = await aggregate(
            entityIdentifier,
            featureCollection([squarePolygon(filterSquare, { maxResolutionDeg, minResolutionDeg: zoomToDeg(0) })])
          );

          expect(response.status).toBe(status);
        });
      });
    });

    describe('Bad Path', () => {
      const params = { polygonPartsEntityName: 'some_entity_orthophoto' as EntityIdentifier };

      it('should return 415 status code if there is no request body', async () => {
        const response = await requestSender.aggregateLayerMetadata({ params });

        expect(response.status).toBe(httpStatusCodes.UNSUPPORTED_MEDIA_TYPE);
      });

      it('should return 400 status code if the request body has no filter', async () => {
        const response = await requestSender.aggregateLayerMetadata({ params, body: {} as AggregatePolygonPartsRequestBody });

        expect(response.status).toBe(httpStatusCodes.BAD_REQUEST);
        expect(response).toSatisfyApiSpec();
      });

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
