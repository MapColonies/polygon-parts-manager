import { ConflictError, InternalServerError, NotFoundError } from '@map-colonies/error-types';
import type { Logger } from '@map-colonies/js-logger';
import { degreesPerPixelToZoomLevel, zoomLevelToResolutionMeter } from '@map-colonies/mc-utils';
import type { PolygonPartValidationError, PolygonPartsChunkValidationResult } from '@map-colonies/raster-shared';
import { CORE_VALIDATIONS, JobTypes, ValidationErrorType } from '@map-colonies/raster-shared';
import lodash, { omit, uniqBy } from 'lodash';
import { inject, injectable } from 'tsyringe';
import type { EntityManager, SelectQueryBuilder } from 'typeorm';
import { ConnectionManager } from '../../common/connectionManager';
import { SERVICES } from '../../common/constants';
import { ValidationError } from '../../common/errors';
import type { ApplicationConfig, DbConfig, IConfig } from '../../common/interfaces';
import { deleteValidationsTable } from '../../common/utils';
import { HistoryManager } from '../../history/models/historyManager';
import { History } from '../DAL/history';
import { PolygonPart } from '../DAL/polygonPart';
import { payloadToInsertPartsDataToHistory, payloadToInsertValidationsData, setRepositoryTablePath } from '../DAL/utils';
import { ValidatePart } from '../DAL/validationPart';
import { ValidatePolygonPartsRequestBody } from '../controllers/interfaces';
import {
  findSelectOutputColumns,
  geometryColumn,
  idColumn,
  insertionOrderColumn,
  minResolutionDeg,
  requestFeatureId,
  resolutionDegreeColumn,
} from './constants';
import type {
  AggregateLayerMetadataOptions,
  AggregationLayerMetadataResponse,
  DatabaseObjectQualifiedName,
  EntitiesMetadata,
  EntityName,
  EntityNames,
  ExistsOptions,
  ExistsResponse,
  FilterQueryMetadata,
  FindPolygonPartsOptions,
  FindPolygonPartsQueryResponse,
  FindPolygonPartsResponse,
  FindQueryFilterOptions,
  FindQuerySelectOptions,
  IntersectionOptions,
  IntersectionQueryResponse,
  IntersectionResponse,
  PolygonPartsPayload,
  PolygonPartsResponse,
  ProcessPolygonPartsOptions,
} from './interfaces';

type EntitiesMetadataWithoutValidations = Pick<EntitiesMetadata, 'entityIdentifier'> & {
  entitiesNames: Omit<EntitiesMetadata['entitiesNames'], 'validations'>;
};
interface CountQueryResponse {
  count: number;
  ids: string[];
}
interface ValidationCountSummary {
  count: number;
  parts: PolygonPartValidationError[];
}

@injectable()
export class PolygonPartsManager {
  private readonly applicationConfig: ApplicationConfig;
  private readonly schema: DbConfig['schema'];
  private readonly findMaxDecimalDigits: ApplicationConfig['entities']['polygonParts']['find']['maxDecimalDigits'];
  private readonly zoomLevelThreshold: ApplicationConfig['validation']['zoomLevelThreshold'];

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.CONFIG) private readonly config: IConfig,
    @inject(SERVICES.CONNECTION_MANAGER) private readonly connectionManager: ConnectionManager,
    @inject(HistoryManager) private readonly historyManager: HistoryManager
  ) {
    this.applicationConfig = this.config.get('application');
    this.schema = config.get('db.schema');
    this.findMaxDecimalDigits = this.config.get('application.entities.polygonParts.find.maxDecimalDigits');
    this.zoomLevelThreshold = this.config.get('application.validation.zoomLevelThreshold');
  }

  public async createPolygonParts(polygonPartsPayload: PolygonPartsPayload, entitiesMetadata: EntitiesMetadata): Promise<PolygonPartsResponse> {
    const { catalogId } = polygonPartsPayload;
    const logger = this.logger.child({ catalogId });
    logger.info({ msg: 'Creating polygon parts' });

    try {
      const polygonPartsEntityName = await this.connectionManager.getDataSource().transaction(async (entityManager) => {
        const entitiesMetadataWithoutValidations: EntitiesMetadataWithoutValidations = {
          entityIdentifier: entitiesMetadata.entityIdentifier,
          entitiesNames: omit(entitiesMetadata.entitiesNames, 'validations'),
        };
        const baseIngestionContext = {
          entityManager,
          logger,
          entitiesMetadata: entitiesMetadataWithoutValidations,
        };

        await entityManager.query(`SET search_path TO ${this.schema},public`);
        const existingEntities = await this.checkExistingEntities(baseIngestionContext);
        if (existingEntities.length > 0) {
          throw new ConflictError(`Table(s) with the name '${existingEntities.join()}' already exist(s)`);
        }
        const ingestionContext = { ...baseIngestionContext, polygonPartsPayload };
        await this.createTables(ingestionContext);
        await this.insertParts(ingestionContext);
        await this.calculatePolygonParts(ingestionContext);

        return entitiesMetadata.entityIdentifier;
      });

      return { polygonPartsEntityName };
    } catch (error) {
      const errorMessage = 'Create polygon parts transaction failed';
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  public async existsPolygonParts(options: ExistsOptions): Promise<ExistsResponse> {
    const { entitiesMetadata, payload } = options;
    this.logger.info({ msg: 'Checking polygon parts exists', payload });

    try {
      const polygonPartsEntityName = await this.connectionManager.getDataSource().transaction(async (entityManager) => {
        const entitiesMetadataWithoutValidations: EntitiesMetadataWithoutValidations = {
          entityIdentifier: entitiesMetadata.entityIdentifier,
          entitiesNames: omit(entitiesMetadata.entitiesNames, 'validations'),
        };
        const baseIngestionContext = {
          entityManager,
          logger: this.logger,
          entitiesMetadata: entitiesMetadataWithoutValidations,
        };

        await entityManager.query(`SET search_path TO ${this.schema},public`);
        const existingEntities = await this.checkExistingEntities(baseIngestionContext);
        if (existingEntities.length === 0) {
          throw new NotFoundError('Entities do not exist(s)');
        } else if (existingEntities.length !== Object.keys(entitiesMetadataWithoutValidations.entitiesNames).length) {
          throw new InternalServerError('Some entities are missing');
        }

        return entitiesMetadata.entityIdentifier;
      });

      return { polygonPartsEntityName };
    } catch (error) {
      const errorMessage = 'Cheking polygon parts exists transaction failed';
      this.logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  public async findPolygonParts<ShouldClip extends boolean>({
    shouldClip,
    polygonPartsEntityName,
    filter,
  }: FindPolygonPartsOptions<ShouldClip>): Promise<FindPolygonPartsResponse<ShouldClip>> {
    const logger = this.logger.child({ polygonPartsEntityName: polygonPartsEntityName.entityName });
    logger.info({ msg: 'Finding polygon parts' });

    try {
      const response = await this.connectionManager.getDataSource().transaction(async (entityManager) => {
        const exists = await this.connectionManager.entityExists(entityManager, polygonPartsEntityName.entityName);
        if (!exists) {
          throw new NotFoundError(`Table with the name '${polygonPartsEntityName.entityName}' doesn't exists`);
        }

        const findPolygonPartsQuery = this.buildFindQuery<ShouldClip>({
          shouldClip,
          entityManager,
          polygonPartsEntityName,
          filter,
          selectOutputColumns: findSelectOutputColumns,
        });

        try {
          const polygonParts = await findPolygonPartsQuery.getRawOne<FindPolygonPartsQueryResponse<ShouldClip>>();
          return polygonParts;
        } catch (error) {
          const errorMessage = `Could not complete find '${polygonPartsEntityName.entityName}'`;
          logger.error({ msg: errorMessage, err: error });
          throw error;
        }
      });

      if (!response) {
        throw new InternalServerError('Could not generate response');
      }

      return response.geojson;
    } catch (error) {
      const errorMessage = 'Find polygon parts transaction failed';
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  public async intersection({ geometry, polygonPartsEntityName }: IntersectionOptions): Promise<IntersectionResponse> {
    const logger = this.logger.child({ polygonPartsEntityName: polygonPartsEntityName.entityName });
    logger.info({ msg: 'Intersection' });

    try {
      const response = await this.connectionManager.getDataSource().transaction(async (entityManager) => {
        const exists = await this.connectionManager.entityExists(entityManager, polygonPartsEntityName.entityName);
        if (!exists) {
          throw new NotFoundError(`Table with the name '${polygonPartsEntityName.entityName}' doesn't exists`);
        }

        const intersectionQuery = this.buildIntersectionQuery({
          entityManager,
          geometry,
          polygonPartsEntityName,
        });

        try {
          const polygonParts = await intersectionQuery.getRawOne<IntersectionQueryResponse>();
          return polygonParts;
        } catch (error) {
          const errorMessage = `Could not complete intersection '${polygonPartsEntityName.entityName}'`;
          logger.error({ msg: errorMessage, err: error });
          throw error;
        }
      });

      if (!response) {
        throw new InternalServerError('Could not generate response');
      }

      return response.geojson;
    } catch (error) {
      const errorMessage = 'Intersection transaction failed';
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  public async updatePolygonParts(
    isSwap: boolean,
    polygonPartsPayload: PolygonPartsPayload,
    entitiesMetadata: EntitiesMetadata
  ): Promise<PolygonPartsResponse> {
    const { catalogId } = polygonPartsPayload;
    const logger = this.logger.child({ catalogId });
    logger.info({ msg: `Updating polygon parts` });

    try {
      const polygonPartsEntityName = await this.connectionManager.getDataSource().transaction(async (entityManager) => {
        const entitiesMetadataWithoutValidations: EntitiesMetadataWithoutValidations = {
          entityIdentifier: entitiesMetadata.entityIdentifier,
          entitiesNames: omit(entitiesMetadata.entitiesNames, 'validations'),
        };
        const baseUpdateContext = {
          entityManager,
          logger,
          entitiesMetadata: entitiesMetadataWithoutValidations,
        };

        await entityManager.query(`SET search_path TO ${this.schema},public`);
        await this.getEntitiesNamesIfExists(baseUpdateContext);
        const updateContext = { ...baseUpdateContext, polygonPartsPayload };
        if (isSwap) {
          await this.truncateEntities(updateContext);
        }
        await this.insertParts(updateContext);
        await this.calculatePolygonParts(updateContext);

        return entitiesMetadata.entityIdentifier;
      });

      return { polygonPartsEntityName };
    } catch (error) {
      const errorMessage = 'Update polygon parts transaction failed';
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  public async aggregateLayerMetadata(options: AggregateLayerMetadataOptions): Promise<AggregationLayerMetadataResponse> {
    const { polygonPartsEntityName } = options;
    // an empty feature list means the whole layer, same as no filter
    const filter = options.filter !== null && options.filter.features.length > 0 ? options.filter : null;

    const logger = this.logger.child({ polygonPartsEntityName });
    logger.info({ msg: 'Metadata aggregation request' });
    logger.debug({ msg: 'Metadata aggregation filter', filter });

    try {
      const response = await this.connectionManager.getDataSource().transaction(async (entityManager) => {
        const exists = await this.connectionManager.entityExists(entityManager, polygonPartsEntityName.entityName);
        if (!exists) {
          throw new NotFoundError(`Table with the name '${polygonPartsEntityName.entityName}' doesn't exists`);
        }

        const { filterQueryMetadata, filteredPolygonPartsQuery } = this.prepareAggregationFilterQuery(entityManager, polygonPartsEntityName, filter);

        const aggregationQueryToExecute = this.buildAggregationLayerMetadataQuery({
          entityManager,
          options,
          filterQueryMetadata,
          filteredPolygonPartsQuery,
        });

        try {
          const result = await aggregationQueryToExecute.getRawOne<{ feature: AggregationLayerMetadataResponse }>();
          return result;
        } catch (error) {
          let errorMessage: string;
          if (error instanceof ValidationError) {
            errorMessage = 'Invalid aggregation metadata response';
          } else {
            errorMessage = 'Could not aggregate polygon parts';
          }
          logger.error({ msg: errorMessage, err: error });
          throw error;
        }
      });

      if (!response) {
        return {
          type: 'Feature',
          geometry: null,
          properties: null,
        };
      }
      if (filter && response.feature.properties !== null) {
        // the delivered resolution is limited by the request, so its meters come from the zoom table and not from the stored values
        const { properties } = response.feature;
        properties.maxResolutionMeter = this.resolutionDegToMeter(properties.maxResolutionDeg);
        properties.minResolutionMeter = this.resolutionDegToMeter(properties.minResolutionDeg);
      }

      return response.feature;
    } catch (error) {
      const errorMessage = 'Aggregation query transaction failed';
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  public async validatePolygonParts(
    validationsPayload: ValidatePolygonPartsRequestBody,
    entitiesMetadata: EntitiesMetadata
  ): Promise<PolygonPartsChunkValidationResult> {
    const { catalogId } = validationsPayload;
    const logger = this.logger.child({ catalogId });
    logger.info({ msg: 'validatePolygonParts', catalogId });
    let mergedPartsErrors: PolygonPartValidationError[] = [];

    try {
      const response = await this.connectionManager.getDataSource().transaction(async (entityManager) => {
        const baseValidationContext = {
          entityManager,
          logger,
          entitiesMetadata,
        };

        await entityManager.query(`SET search_path TO ${this.schema},public`);
        const validationsContext = { ...baseValidationContext, validationsPayload };
        await this.createValidationsTable(validationsContext);
        await this.insertToValidationsTable(validationsContext);
        const stInvalidParts = await this.isValidGeometries(validationsContext);
        const smallGeometriesSummary = await this.smallGeometriesCount(validationsContext);
        const smallHolesSummary = await this.smallHolesCount(validationsContext);

        const errorsSummary: PolygonPartValidationError[][] = [
          stInvalidParts, // e.g. [{id, errors: { "code": 'Geometry_Validity' }}...]
          smallGeometriesSummary.parts, // e.g. [{id, errors: { "code": 'SMALL_GEOMETRY' }}...]
          smallHolesSummary.parts, // e.g. [{id, errors: { "code": 'SMALL_HOLE' }}...]
        ];

        if (validationsPayload.jobType === JobTypes.Ingestion_Update) {
          const invalidResolutions = await this.validateResolutions(validationsContext);
          errorsSummary.push(invalidResolutions);
        }

        mergedPartsErrors = lodash(errorsSummary.flat())
          .groupBy('id')
          .map((group, id) => ({
            id,
            errors: uniqBy(
              group.flatMap((g) => g.errors),
              'code'
            ),
          }))
          .value();

        await this.updateFinishedValidationsRows(validationsContext);
        const transactionResponse = {
          parts: mergedPartsErrors,
          smallHolesCount: smallHolesSummary.count,
        };
        return transactionResponse;
      });
      return response;
    } catch (error) {
      const errorMessage = 'Validations query transaction failed';
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  public async deleteValidationPolygonParts(entitiesMetadata: EntitiesMetadata): Promise<void> {
    const { entityName: validationsEntityName, databaseObjectQualifiedName: validationsEntityQualifiedName } =
      entitiesMetadata.entitiesNames.validations;

    const logger = this.logger.child({ validationsEntityName });
    logger.info({ msg: 'deleting validations table', validationsEntityName });

    try {
      await this.connectionManager.getDataSource().transaction(async (entityManager) => {
        await entityManager.query(`SET search_path TO ${this.schema},public`);

        const entityExists = await this.connectionManager.entityExists(entityManager, validationsEntityName);
        if (!entityExists) {
          throw new NotFoundError(`Table with the name '${validationsEntityName}' doesn't exists`);
        }

        await deleteValidationsTable(entityManager, this.schema, validationsEntityName, validationsEntityQualifiedName, logger);
      });
    } catch (error) {
      const errorMessage = 'Validation table deletes query transaction failed';
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  public async deletePolygonParts(entitiesMetadata: EntitiesMetadata): Promise<void> {
    const {
      polygonParts: { entityName: polygonPartsEntityName, databaseObjectQualifiedName: polygonPartsQualifiedName },
      history: { databaseObjectQualifiedName: historyQualifiedName },
      validations: { entityName: validationsEntityName, databaseObjectQualifiedName: validationsQualifiedName },
    } = entitiesMetadata.entitiesNames;

    const logger = this.logger.child({ polygonPartsEntityName });
    logger.info({ msg: 'deleting polygon parts layer' });

    try {
      await this.connectionManager.getDataSource().transaction(async (entityManager) => {
        await entityManager.query(`SET search_path TO ${this.schema},public`);

        const entityExists = await this.connectionManager.entityExists(entityManager, polygonPartsEntityName);
        if (!entityExists) {
          throw new NotFoundError(`Table with the name '${polygonPartsEntityName}' doesn't exist`);
        }

        logger.info({ msg: 'dropping polygon parts table', tableName: polygonPartsQualifiedName });
        await entityManager.query(`DROP TABLE ${polygonPartsQualifiedName}`);
        logger.info({ msg: 'dropping history table', tableName: historyQualifiedName });
        await entityManager.query(`DROP TABLE ${historyQualifiedName}`);
        const validationExists = await this.connectionManager.entityExists(entityManager, validationsEntityName);
        if (validationExists) {
          await deleteValidationsTable(entityManager, this.schema, validationsEntityName, validationsQualifiedName, logger);
        }
      });
    } catch (error) {
      const errorMessage = 'Delete polygon parts transaction failed';
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  public async process(options: ProcessPolygonPartsOptions): Promise<void> {
    const { entitiesMetadata, shouldClearEntities = false } = options;
    const {
      history: { databaseObjectQualifiedName: historyEntityQualifiedName, entityName: historyEntityName },
      polygonParts: { databaseObjectQualifiedName: polygonPartsEntityQualifiedName, entityName: polygonPartsEntityName },
      validations: { entityName: validationsEntityName },
    } = entitiesMetadata.entitiesNames;

    const logger = this.logger.child({ validationsEntityName, shouldClearEntities });
    logger.info({ msg: 'processing polygon parts from validation table' });

    try {
      await this.connectionManager.getDataSource().transaction(async (entityManager) => {
        await entityManager.query(`SET search_path TO ${this.schema},public`);

        const validationTableExists = await this.connectionManager.entityExists(entityManager, validationsEntityName);
        if (!validationTableExists) {
          throw new NotFoundError(`Validation table with the name '${validationsEntityName}' doesn't exist`);
        }

        if (shouldClearEntities) {
          const polygonPartsExists = await this.connectionManager.entityExists(entityManager, polygonPartsEntityName);
          const historyExists = await this.connectionManager.entityExists(entityManager, historyEntityName);

          if (!polygonPartsExists || !historyExists) {
            throw new NotFoundError(
              `Cannot truncate tables that don't exist. Missing: ${[
                !polygonPartsExists && polygonPartsEntityName,
                !historyExists && historyEntityName,
              ]
                .filter(Boolean)
                .join(', ')}`
            );
          }

          logger.debug({ msg: 'truncating polygon parts and history tables' });
          await this.truncateEntity(entityManager, polygonPartsEntityName);
          await this.truncateEntity(entityManager, historyEntityName);
        }

        logger.debug({ msg: 'ensuring polygon parts and history tables exist' });
        await this.connectionManager.createInheritedTable(entityManager, polygonPartsEntityQualifiedName, '"polygon_parts"');
        await this.connectionManager.createInheritedTable(entityManager, historyEntityQualifiedName, '"history"');

        await this.historyManager.moveValidationsToHistoryInTransaction({ entitiesMetadata, entityManager });

        logger.debug({ msg: 'processing history parts into polygon parts table', historyEntityQualifiedName, polygonPartsEntityQualifiedName });
        await entityManager.query(
          `CALL ${this.applicationConfig.updatePolygonPartsTablesStoredProcedure}('${historyEntityQualifiedName}'::regclass, '${polygonPartsEntityQualifiedName}'::regclass, ${this.applicationConfig.entities.polygonParts.minAreaSquareDeg});`
        );

        logger.info({
          msg: 'polygon parts processed successfully',
          historyEntityQualifiedName,
          polygonPartsEntityQualifiedName,
        });
      });
    } catch (error) {
      const errorMessage = 'Process polygon parts transaction failed';
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  private prepareAggregationFilterQuery(
    entityManager: EntityManager,
    polygonPartsEntityName: EntityNames,
    filter: FindPolygonPartsOptions<true>['filter']
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): { filterQueryMetadata?: FilterQueryMetadata; filteredPolygonPartsQuery?: SelectQueryBuilder<any> } {
    if (!filter) {
      return { filterQueryMetadata: undefined, filteredPolygonPartsQuery: undefined };
    }

    const filterQueryMetadata: FilterQueryMetadata = {
      filterQueryAlias: 'filtered_parts',
      filterRequestFeatureIds: 'request_feature_ids',
      selectOutputColumns: [
        'imaging_time_begin_utc',
        'imaging_time_end_utc',
        'greatest("resolution_degree", requested_max_resolution_deg) as "resolution_degree"',
        'resolution_meter',
        'horizontal_accuracy_ce90',
        'sensors',
        'ingestion_date_utc',
        'product_version',
      ],
    };

    const filteredPolygonPartsQuery = this.buildFilterQuery({
      entityManager,
      filter: { inputFilter: filter, ...filterQueryMetadata },
      shouldClip: true,
      polygonPartsEntityName,
    });

    return { filterQueryMetadata, filteredPolygonPartsQuery };
  }

  private async isValidGeometries(context: {
    entitiesMetadata: EntitiesMetadata;
    entityManager: EntityManager;
    logger: Logger;
  }): Promise<PolygonPartValidationError[]> {
    const {
      entityManager,
      logger,
      entitiesMetadata: {
        entitiesNames: {
          validations: { databaseObjectQualifiedName: validationsEntityQualifiedName },
        },
      },
    } = context;
    logger.info({ msg: 'Calculating is valid geometries', validationsEntityQualifiedName });
    try {
      const rows = await entityManager
        .createQueryBuilder()
        .select('table.id', 'id') // alias as "id" so raw object has { id: ... }
        .from(validationsEntityQualifiedName, 'table')
        .where('validated = :validated', { validated: false })
        .andWhere('NOT ST_IsValid(footprint)')
        .getRawMany<{ id: string }>();

      const result = rows.map(({ id }) => ({
        id,
        errors: [{ code: ValidationErrorType.GEOMETRY_VALIDITY }],
      }));

      return result;
    } catch (error) {
      const errorMessage = `Could not create polygon parts validation table: ${validationsEntityQualifiedName}`;
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  private async smallGeometriesCount(context: {
    entitiesMetadata: EntitiesMetadata;
    entityManager: EntityManager;
    logger: Logger;
  }): Promise<ValidationCountSummary> {
    const {
      entityManager,
      logger,
      entitiesMetadata: {
        entitiesNames: {
          validations: { databaseObjectQualifiedName: validationsEntityQualifiedName },
        },
      },
    } = context;
    logger.info({ msg: 'calculating small area geometries', validationsEntityQualifiedName });
    try {
      const [dbResponse] = await entityManager.query<CountQueryResponse[]>(
        `SELECT * FROM ${this.applicationConfig.validateSmallGeometriesFunction}($1, $2)`,
        [validationsEntityQualifiedName, this.applicationConfig.validation.areaThresholdSquareMeters]
      );

      if (dbResponse === undefined) {
        throw new Error('small geometries validation query returned no result');
      }

      const summary = {
        count: dbResponse.count,
        parts: dbResponse.ids.map((id) => ({
          id,
          errors: [{ code: ValidationErrorType.SMALL_GEOMETRY }],
        })),
      };

      return summary;
    } catch (error) {
      const errorMessage = `Could not calculte small geometries: ${validationsEntityQualifiedName}`;
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  private async insertToValidationsTable(context: {
    entitiesMetadata: EntitiesMetadata;
    entityManager: EntityManager;
    logger: Logger;
    validationsPayload: ValidatePolygonPartsRequestBody;
  }): Promise<void> {
    const {
      entityManager,
      entitiesMetadata: {
        entitiesNames: {
          validations: { databaseObjectQualifiedName: validationsEntityQualifiedName },
        },
      },
      logger,
      validationsPayload,
    } = context;
    logger.debug({ msg: 'Inserting polygon parts data' });

    const insertValidationsPartData = payloadToInsertValidationsData(validationsPayload, this.applicationConfig.arraySeparator);

    try {
      const part = entityManager.getRepository(ValidatePart);
      setRepositoryTablePath(part, validationsEntityQualifiedName);
      await part.save(insertValidationsPartData, { chunk: this.applicationConfig.chunkSize });
    } catch (error) {
      const errorMessage = `Could not insert polygon parts data to table '${validationsEntityQualifiedName}'`;
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  private async createValidationsTable(context: { entitiesMetadata: EntitiesMetadata; entityManager: EntityManager; logger: Logger }): Promise<void> {
    const {
      entityManager,
      logger,
      entitiesMetadata: {
        entitiesNames: {
          validations: { databaseObjectQualifiedName: validationsEntityQualifiedName },
        },
      },
    } = context;
    logger.debug({ msg: 'Creating polygon parts validation' });

    try {
      await entityManager.query(
        `CALL ${this.applicationConfig.createPolygonPartsValidationsTablesStoredProcedure}('${validationsEntityQualifiedName}');`
      );
    } catch (error) {
      const errorMessage = `Could not create validation parts tables: '${validationsEntityQualifiedName}' `;
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  private async smallHolesCount(context: {
    entitiesMetadata: EntitiesMetadata;
    entityManager: EntityManager;
    logger: Logger;
  }): Promise<ValidationCountSummary> {
    const {
      entityManager,
      logger,
      entitiesMetadata: {
        entitiesNames: {
          validations: { databaseObjectQualifiedName: validationsEntityQualifiedName },
        },
      },
    } = context;
    logger.info({ msg: 'calculating small holes', validationsEntityQualifiedName });
    try {
      const [dbResponse] = await entityManager.query<CountQueryResponse[]>(
        `SELECT * FROM ${this.applicationConfig.validateSmallHolesFunction}($1, $2)`,
        [validationsEntityQualifiedName, this.applicationConfig.validation.areaThresholdSquareMeters]
      );

      if (dbResponse === undefined) {
        throw new Error('small holes validation query returned no result');
      }

      const summary = {
        count: dbResponse.count,
        parts: dbResponse.ids.map((id) => ({
          id,
          errors: [{ code: ValidationErrorType.SMALL_HOLES }],
        })),
      };

      return summary;
    } catch (error) {
      const errorMessage = `Could not get summary of small holes in: ${validationsEntityQualifiedName}`;
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  private async updateFinishedValidationsRows(context: {
    entitiesMetadata: EntitiesMetadata;
    entityManager: EntityManager;
    logger: Logger;
  }): Promise<void> {
    const {
      entityManager,
      logger,
      entitiesMetadata: {
        entitiesNames: {
          validations: { databaseObjectQualifiedName: validationsEntityQualifiedName },
        },
      },
    } = context;
    logger.debug({ msg: 'Updating finished validation rows', validationsEntityQualifiedName });
    try {
      await entityManager
        .createQueryBuilder()
        .update(validationsEntityQualifiedName)
        .set({ validated: true })
        .where('validated = :validated', { validated: false })
        .execute();
    } catch (error) {
      const errorMessage = `Could not update validation table: ${validationsEntityQualifiedName}`;
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  private async validateResolutions(context: {
    entitiesMetadata: EntitiesMetadata;
    entityManager: EntityManager;
    logger: Logger;
  }): Promise<PolygonPartValidationError[]> {
    const {
      entityManager,
      logger,
      entitiesMetadata: {
        entitiesNames: {
          validations: { databaseObjectQualifiedName: validationsEntityQualifiedName },
          polygonParts: { entityName: polygonPartsEntityName, databaseObjectQualifiedName: polygonPartsEntityQualifiedName },
        },
      },
    } = context;
    logger.info({ msg: 'validating resolutions', validationsEntityQualifiedName });
    try {
      const entityExists = await this.connectionManager.entityExists(entityManager, polygonPartsEntityName);
      if (!entityExists) {
        throw new NotFoundError(`Table with the name '${polygonPartsEntityQualifiedName}' doesn't exists`);
      }

      const rows = await entityManager
        .createQueryBuilder()
        .select('res.id', 'id')
        .addSelect('res.new_resolution_degree', 'newResolutionDegree')
        .addSelect('res.existing_resolution_degree', 'existingResolutionDegree')
        .from(
          (qb) =>
            qb
              .select(
                `(${this.applicationConfig.validateResolutionsFunction}(:qualifiedValidationName, :qualifiedPolygonPartsName, :minAreaSquareDeg)).*`
              )
              .fromDummy()
              .setParameters({
                qualifiedValidationName: validationsEntityQualifiedName,
                qualifiedPolygonPartsName: polygonPartsEntityQualifiedName,
                minAreaSquareDeg: this.applicationConfig.validation.resolution.minAreaSquareDeg,
              }),
          'res'
        )
        .getRawMany<{ id: string; newResolutionDegree: number; existingResolutionDegree: number }>();

      const result = rows.map((row) => {
        const resNew = row.newResolutionDegree;
        const resExisting = row.existingResolutionDegree;
        const zoomLevelDifference = degreesPerPixelToZoomLevel(resExisting) - degreesPerPixelToZoomLevel(resNew);
        const isExceeded = zoomLevelDifference > this.zoomLevelThreshold;

        return {
          id: row.id,
          errors: [{ code: ValidationErrorType.RESOLUTION, isExceeded }],
        };
      });
      return result;
    } catch (error) {
      const errorMessage = `Could not get validate resolutions in: ${validationsEntityQualifiedName}`;
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  private resolutionDegToMeter(resolutionDeg: number): number {
    const resolutionMeter = zoomLevelToResolutionMeter(degreesPerPixelToZoomLevel(resolutionDeg));
    if (resolutionMeter === undefined) {
      throw new InternalServerError(`Could not convert resolution ${resolutionDeg} degrees/pixel to meters`);
    }
    return resolutionMeter;
  }

  private buildAggregationLayerMetadataQuery(context: {
    entityManager: EntityManager;
    options: AggregateLayerMetadataOptions;
    filterQueryMetadata?: FilterQueryMetadata;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    filteredPolygonPartsQuery: SelectQueryBuilder<any> | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }): SelectQueryBuilder<any> {
    const { fixGeometry, maxDecimalDigits, simplifyGeometry } = this.applicationConfig.aggregation;
    const {
      entityManager,
      options: { polygonPartsEntityName },
      filterQueryMetadata,
      filteredPolygonPartsQuery,
    } = context;

    const baseTable = filterQueryMetadata?.filterQueryAlias ?? polygonPartsEntityName.databaseObjectQualifiedName;
    const queryBuilder = filteredPolygonPartsQuery ?? entityManager.createQueryBuilder();

    // eslint-disable-next-line @typescript-eslint/no-magic-numbers
    const precision = Math.pow(10, -maxDecimalDigits);
    const footprintUnionCTE = entityManager
      .createQueryBuilder()
      .select(`st_union(st_reduceprecision("polygon_part".footprint, ${precision}), ${precision})`, 'footprint_union')
      .from(baseTable, 'polygon_part');

    const footprintSmoothCTE = entityManager
      .createQueryBuilder()
      .select(
        fixGeometry.enabled
          ? `st_buffer(st_buffer("footprint_union".footprint_union, ${fixGeometry.bufferSizeDeg}, ${fixGeometry.bufferStyleParameters}), -${fixGeometry.bufferSizeDeg}, ${fixGeometry.bufferStyleParameters})`
          : `'POLYGON EMPTY'::geometry`,
        'footprint_buffer'
      )
      .addSelect('"footprint_union".footprint_union', 'footprint_union')
      .from('footprint_union', 'footprint_union');

    const footprintFixEmptyCTE = entityManager
      .createQueryBuilder()
      .select(
        `case when st_isempty("footprint_smooth".footprint_buffer) then "footprint_smooth".footprint_union else "footprint_smooth".footprint_buffer end`,
        'footprint'
      )
      .from('footprint_smooth', 'footprint_smooth');

    const footprintSimplifyCTE = entityManager
      .createQueryBuilder()
      .select(
        simplifyGeometry.enabled
          ? `st_union(st_simplifypreservetopology("footprint_fix_empty".footprint, ${simplifyGeometry.toleranceDeg}))`
          : '"footprint_fix_empty".footprint',
        'footprint'
      )
      .from('footprint_fix_empty', 'footprint_fix_empty');

    const footprintAggregationCTE = entityManager
      .createQueryBuilder()
      .select(
        `st_asgeojson(st_geometryn(st_collect("footprint_simplify".footprint), 1), maxdecimaldigits => ${maxDecimalDigits}, options => 1)::json`,
        'geometry'
      )
      .addSelect(
        `trim(both '[]' from (st_asgeojson(st_geometryn(st_collect("footprint_simplify".footprint), 1), maxdecimaldigits => ${maxDecimalDigits}, options => 1)::json ->> 'bbox'))`,
        'bbox'
      )
      .addSelect(`st_isempty(st_geometryn(st_collect("footprint_simplify".footprint), 1))`, 'is_empty')
      .from('footprint_simplify', 'footprint_simplify');

    const metadataAggregationCTE = entityManager
      .createQueryBuilder()
      .select('min("polygon_part".imaging_time_begin_utc)::timestamptz', 'imagingTimeBeginUTC')
      .addSelect('max("polygon_part".imaging_time_end_utc)::timestamptz', 'imagingTimeEndUTC')
      .addSelect('min("polygon_part".resolution_degree)::numeric', 'maxResolutionDeg') // maxResolutionDeg - refers to the best value (lower is better)
      .addSelect('max("polygon_part".resolution_degree)::numeric', 'minResolutionDeg') // minResolutionDeg - refers to the worst value (higher is worse)
      .addSelect('min("polygon_part".resolution_meter)::numeric', 'maxResolutionMeter') // maxResolutionMeter - refers to the best value (lower is better)
      .addSelect('max("polygon_part".resolution_meter)::numeric', 'minResolutionMeter') // minResolutionMeter - refers to the worst value (higher is worse)
      .addSelect('min("polygon_part".horizontal_accuracy_ce90)::numeric', 'maxHorizontalAccuracyCE90') // maxHorizontalAccuracyCE90 - refers to the best value (lower is better)
      .addSelect('max("polygon_part".horizontal_accuracy_ce90)::numeric', 'minHorizontalAccuracyCE90') // minHorizontalAccuracyCE90 - refers to the worst value (higher is worse)
      .addSelect((subQuery) => {
        return subQuery.select(`array_agg("sensors_sub_query".sensors_records)`).from((innerSubQuery) => {
          const query = innerSubQuery
            .select(`unnest(string_to_array("polygon_part".sensors, '${this.applicationConfig.arraySeparator}'))`, 'sensors_records')
            .distinct(true)
            .from(baseTable, 'polygon_part')
            .orderBy('sensors_records', 'ASC');
          return query;
        }, 'sensors_sub_query');
      }, 'sensors')
      .from(baseTable, 'polygon_part');

    if (filteredPolygonPartsQuery) {
      metadataAggregationCTE
        .addSelect('max("polygon_part".ingestion_date_utc)::timestamptz', 'ingestionDateUTC')
        .addSelect(
          `(array_agg("polygon_part".product_version order by string_to_array("polygon_part".product_version, '.')::int[] desc))[1]`,
          'productVersion'
        );
    }

    const aggregationQueryBuilder = queryBuilder
      .addCommonTableExpression(footprintUnionCTE, 'footprint_union')
      .addCommonTableExpression(footprintSmoothCTE, 'footprint_smooth')
      .addCommonTableExpression(footprintFixEmptyCTE, 'footprint_fix_empty')
      .addCommonTableExpression(footprintSimplifyCTE, 'footprint_simplify')
      .addCommonTableExpression(footprintAggregationCTE, 'footprint_aggregation')
      .addCommonTableExpression(metadataAggregationCTE, 'metadata_aggregation')
      .select(
        `
        jsonb_build_object(
          'type', 'Feature',
          'geometry', footprint_aggregation.geometry,
          'properties', CASE 
            WHEN footprint_aggregation.is_empty OR footprint_aggregation.geometry IS NULL THEN NULL
            ELSE jsonb_build_object(
              'imagingTimeBeginUTC', metadata_aggregation."imagingTimeBeginUTC",
              'imagingTimeEndUTC', metadata_aggregation."imagingTimeEndUTC",
              'maxResolutionDeg', metadata_aggregation."maxResolutionDeg",
              'minResolutionDeg', metadata_aggregation."minResolutionDeg",
              'maxResolutionMeter', metadata_aggregation."maxResolutionMeter",
              'minResolutionMeter', metadata_aggregation."minResolutionMeter",
              'maxHorizontalAccuracyCE90', metadata_aggregation."maxHorizontalAccuracyCE90",
              'minHorizontalAccuracyCE90', metadata_aggregation."minHorizontalAccuracyCE90",
              'sensors', metadata_aggregation."sensors",
              'productBoundingBox', footprint_aggregation.bbox${
                filteredPolygonPartsQuery
                  ? `,\n              'ingestionDateUTC', metadata_aggregation."ingestionDateUTC",\n              'productVersion', metadata_aggregation."productVersion"`
                  : ''
              }
            )
          END
        )`,
        'feature'
      )
      .from('footprint_aggregation', 'footprint_aggregation')
      .addFrom('metadata_aggregation', 'metadata_aggregation');

    return aggregationQueryBuilder;
  }

  //TODO: refocator- merge this with getEntitiesNamesIfExists
  private async checkExistingEntities(context: {
    entityManager: EntityManager;
    logger: Logger;
    entitiesMetadata: EntitiesMetadataWithoutValidations;
  }): Promise<DatabaseObjectQualifiedName[]> {
    const { entityManager, logger, entitiesMetadata } = context;
    const { entitiesNames } = entitiesMetadata;
    logger.debug({ msg: 'Checking polygon parts entities existence', entitiesMetadata });

    const entitiesExist = await Promise.all<[DatabaseObjectQualifiedName, boolean]>(
      Object.values(entitiesNames).map(async ({ databaseObjectQualifiedName, entityName }) => {
        try {
          const entityExists = await this.connectionManager.entityExists(entityManager, entityName);
          return [databaseObjectQualifiedName, entityExists] satisfies [DatabaseObjectQualifiedName, boolean];
        } catch (error) {
          const errorMessage = `Could not verify polygon parts table name '${databaseObjectQualifiedName}' is available`;
          logger.error({ msg: errorMessage, err: error });
          throw error;
        }
      })
    );
    return entitiesExist.filter(([, exists]) => exists).map(([databaseObjectQualifiedName]) => databaseObjectQualifiedName);
  }

  private buildFindQuery<ShouldClip extends boolean = boolean>(
    context: Pick<FindPolygonPartsOptions, 'polygonPartsEntityName' | 'shouldClip'> & {
      entityManager: EntityManager;
      filter: FindPolygonPartsOptions['filter'];
      selectOutputColumns: string[];
    }
  ): SelectQueryBuilder<FindPolygonPartsQueryResponse<ShouldClip>> {
    const { filter: inputFilter, selectOutputColumns } = context;
    const filterQuery = { filterQueryAlias: 'output_properties', filterRequestFeatureIds: 'request_feature_ids', selectOutputColumns };

    const findFilterQuery = this.buildFilterQuery({
      ...context,
      filter: { inputFilter, ...filterQuery },
    });

    const findSelectQuery = this.buildFindSelectQuery({
      geometryColumn,
      filter: { findFilterQuery, ...filterQuery },
      requestFeatureId,
    })
      .from<FindPolygonPartsQueryResponse<ShouldClip>>(filterQuery.filterQueryAlias, filterQuery.filterQueryAlias)
      .where(`st_geometrytype(${geometryColumn}) = :geometryType`, { geometryType: 'ST_Polygon' });

    return findSelectQuery;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private buildFindSelectQuery(context: FindQuerySelectOptions): SelectQueryBuilder<any> {
    const {
      filter: { filterQueryAlias, filterRequestFeatureIds, findFilterQuery },
      geometryColumn,
      requestFeatureId,
    } = context;
    const requestFeatureIds = ` || jsonb_strip_nulls(
      case
        when array_length(${filterRequestFeatureIds}, 1) is null then '{}'::jsonb
        when array_length(${filterRequestFeatureIds}, 1) = 1 then jsonb_build_object('${requestFeatureId}', ${filterRequestFeatureIds}[1])
        else jsonb_build_object('${requestFeatureId}', ${filterRequestFeatureIds})
      end
    )`;

    const findPolygonPartsSelect = findFilterQuery.select(
      `jsonb_build_object(
          'type', 'FeatureCollection',
          'features', coalesce(jsonb_agg(
            jsonb_build_object(
              'type', 'Feature',
              'geometry', st_asgeojson(${geometryColumn}, ${this.findMaxDecimalDigits})::jsonb,
              'properties', to_jsonb(${filterQueryAlias}) - '{${geometryColumn},${filterRequestFeatureIds}}'::text[] ${requestFeatureIds}
            )
          ), '[]')
        ) AS ${'geojson' satisfies keyof FindPolygonPartsQueryResponse}`
    );
    return findPolygonPartsSelect;
  }

  private buildFilterQuery<ShouldClip extends boolean = boolean>(
    context: FindQueryFilterOptions<ShouldClip>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): SelectQueryBuilder<any> {
    const {
      entityManager,
      filter: {
        filterQueryAlias,
        filterRequestFeatureIds,
        selectOutputColumns: findSelectOutputColumns,
        inputFilter = { type: 'FeatureCollection', features: [] },
      },
      polygonPartsEntityName,
      shouldClip,
    } = context;
    const polygonPart = entityManager.getRepository(PolygonPart);
    setRepositoryTablePath(polygonPart, polygonPartsEntityName.databaseObjectQualifiedName);

    const inputFilterGeometriesCTE = `select *
      from jsonb_to_recordset('${JSON.stringify(inputFilter)}'::jsonb -> 'features') as x(geometry jsonb, properties jsonb, id jsonb)`;

    const filterGeometriesCTE = entityManager
      .createQueryBuilder()
      .select('st_setsrid(st_geomfromgeojson(geometry), 4326)', 'filter_geometry')
      .addSelect('properties')
      .addSelect('id', 'filter_id')
      .from('input_filter_geometries', 'input_filter_geometries');

    const isEmptyFilterCTE = entityManager.createQueryBuilder().select('not exists (select 1 from filter_geometries)', 'is_empty_filter').fromDummy();

    const intersectedPolygonPartsCTE = polygonPart
      .createQueryBuilder('polygon_part')
      .select(idColumn, 'polygon_part_id')
      .addSelect(
        `${
          shouldClip
            ? `case when not ( select is_empty_filter from is_empty_filter ) then st_intersection(${geometryColumn}, filter_geometry) else ${geometryColumn} end`
            : geometryColumn
        }`,
        geometryColumn
      )
      .addSelect('filter_id')
      .addSelect(`(properties ->> 'maxResolutionDeg')::numeric`, 'max_resolution_deg')
      .leftJoin(
        'filter_geometries',
        'filter_geometries',
        `st_relate(${geometryColumn}, filter_geometry, 'T********') and filter_geometry && ${geometryColumn}` // st_relate uses DE-9IM pattern of 'T********', to model interior interesection between two geometries
      )
      .where('filter_geometry is not null')
      .andWhere(`resolution_degree <= coalesce((properties ->> '${minResolutionDeg}')::numeric, ${CORE_VALIDATIONS.resolutionDeg.max})`)
      .orWhere('(select is_empty_filter from is_empty_filter)');

    const filteredPolygonPartsCTE = entityManager
      .createQueryBuilder()
      .select('polygon_part_id')
      .addSelect(`(st_dump(${geometryColumn})).geom`, geometryColumn)
      .addSelect(`array_remove(array_agg(filter_id), NULL)`, 'filter_ids')
      .addSelect('min(max_resolution_deg)', 'requested_max_resolution_deg')
      .from('intersected_polygon_parts', 'intersected_polygon_parts')
      .groupBy('polygon_part_id')
      .addGroupBy(geometryColumn);

    const outputPropertiesCTE = polygonPart
      .createQueryBuilder('polygon_part')
      .select(`filtered_polygon_parts.${geometryColumn}`, geometryColumn)
      .addSelect(findSelectOutputColumns)
      .addSelect('filter_ids', filterRequestFeatureIds)
      .orderBy(insertionOrderColumn)
      .innerJoin('filtered_polygon_parts', 'filtered_polygon_parts', 'id = polygon_part_id');

    const filterPolygonPartsQuery = entityManager
      .createQueryBuilder()
      .addCommonTableExpression(inputFilterGeometriesCTE, 'input_filter_geometries')
      .addCommonTableExpression(filterGeometriesCTE, 'filter_geometries')
      .addCommonTableExpression(isEmptyFilterCTE, 'is_empty_filter')
      .addCommonTableExpression(intersectedPolygonPartsCTE, 'intersected_polygon_parts')
      .addCommonTableExpression(filteredPolygonPartsCTE, 'filtered_polygon_parts')
      .addCommonTableExpression(outputPropertiesCTE, filterQueryAlias);

    return filterPolygonPartsQuery;
  }

  private buildIntersectionQuery(
    context: IntersectionOptions & {
      entityManager: EntityManager;
    }
  ): SelectQueryBuilder<IntersectionQueryResponse> {
    const { entityManager, geometry, polygonPartsEntityName } = context;
    const { maxDecimalDigits } = this.applicationConfig.entities.polygonParts.intersection;
    const inputFeature = geometry.features[0];
    if (inputFeature === undefined) {
      throw new Error('intersection geometry must contain at least one feature');
    }
    const polygonalGeoJSONGeometryString = JSON.stringify(inputFeature.geometry);

    const outputGeometryCTE = entityManager
      .createQueryBuilder()
      .select(`st_intersection(${geometryColumn}, st_setsrid(st_geomfromgeojson('${polygonalGeoJSONGeometryString}'), 4326))`, 'geometry')
      .from<IntersectionResponse>(polygonPartsEntityName.databaseObjectQualifiedName, polygonPartsEntityName.entityName)
      .where(`${resolutionDegreeColumn} <= :resolutionDegree`, { resolutionDegree: inputFeature.properties.resolutionDegree })
      .andWhere(`st_intersects(${geometryColumn}, st_setsrid(st_geomfromgeojson(:geometry), 4326))`, { geometry: inputFeature.geometry });

    const unionedGeometriesCTE = entityManager
      .createQueryBuilder()
      .select(`st_union(geometry)`, 'geometry')
      .from('output_geometry', 'output_geometry')
      .where(`st_geometrytype(geometry) in ('ST_Polygon', 'ST_MultiPolygon')`)
      .andWhere(`st_area(geometry) >= :minArea`, { minArea: this.applicationConfig.entities.polygonParts.intersection.minAreaSquareDeg });

    const intersectionQuery = entityManager
      .createQueryBuilder()
      .addCommonTableExpression(outputGeometryCTE, 'output_geometry')
      .addCommonTableExpression(unionedGeometriesCTE, 'unioned_geometries')
      .select(
        `jsonb_build_object(
          'type', 'FeatureCollection',
          'features', coalesce(jsonb_agg(
            jsonb_build_object(
              'type', 'Feature',
              'geometry', st_asgeojson(geometry, ${maxDecimalDigits})::jsonb,
              'properties', '{}'::json
            )
          ), '[]')
        ) AS ${'geojson' satisfies keyof IntersectionQueryResponse}`
      )
      .from<IntersectionQueryResponse>('unioned_geometries', 'unioned_geometries')
      .where('geometry is not null');

    return intersectionQuery;
  }

  private async calculatePolygonParts(context: {
    entitiesMetadata: EntitiesMetadataWithoutValidations;
    entityManager: EntityManager;
    logger: Logger;
  }): Promise<void> {
    const { entityManager, logger, entitiesMetadata } = context;
    const {
      entitiesNames: {
        history: { databaseObjectQualifiedName: partsEntityQualifiedName },
        polygonParts: { databaseObjectQualifiedName: polygonPartsEntityQualifiedName },
      },
    } = entitiesMetadata;
    logger.debug({ msg: 'Updating polygon parts data' });

    try {
      await entityManager.query(
        `CALL ${this.applicationConfig.updatePolygonPartsTablesStoredProcedure}('${partsEntityQualifiedName}'::regclass, '${polygonPartsEntityQualifiedName}'::regclass, ${this.applicationConfig.entities.polygonParts.minAreaSquareDeg});`
      );
    } catch (error) {
      const errorMessage = `Could not update polygon parts data in tables: '${partsEntityQualifiedName}', '${polygonPartsEntityQualifiedName}'`;
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  private async createTables(context: {
    entitiesMetadata: EntitiesMetadataWithoutValidations;
    entityManager: EntityManager;
    logger: Logger;
  }): Promise<void> {
    const {
      entityManager,
      logger,
      entitiesMetadata: {
        entitiesNames: {
          history: { databaseObjectQualifiedName: partsEntityQualifiedName },
          polygonParts: { databaseObjectQualifiedName: polygonPartsEntityQualifiedName },
        },
      },
    } = context;
    logger.debug({ msg: 'Creating polygon parts tables' });

    try {
      await entityManager.query(
        `CALL ${this.applicationConfig.createPolygonPartsTablesStoredProcedure}('${partsEntityQualifiedName}', '${polygonPartsEntityQualifiedName}');`
      );
    } catch (error) {
      const errorMessage = `Could not create polygon parts tables: '${partsEntityQualifiedName}', '${polygonPartsEntityQualifiedName}'`;
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  //TODO: refacotr: combine this with the checkExistingEntities
  private async getEntitiesNamesIfExists(context: {
    entityManager: EntityManager;
    logger: Logger;
    entitiesMetadata: EntitiesMetadataWithoutValidations;
  }): Promise<void> {
    const { entityManager, logger, entitiesMetadata } = context;
    const { entitiesNames } = entitiesMetadata;
    logger.debug({ msg: `Verifying entities exists` });

    await Promise.all(
      Object.values<EntityNames>({ ...entitiesNames }).map(async ({ databaseObjectQualifiedName, entityName }) => {
        try {
          const exists = await this.connectionManager.entityExists(entityManager, entityName);
          if (!exists) {
            throw new NotFoundError(`Table with the name '${databaseObjectQualifiedName}' doesn't exists`);
          }
        } catch (error) {
          const errorMessage = `Could not verify polygon parts table name '${databaseObjectQualifiedName}' is available`;
          logger.error({ msg: errorMessage, err: error });
          throw error;
        }
      })
    );
  }

  private async insertParts(context: {
    entitiesMetadata: EntitiesMetadataWithoutValidations;
    entityManager: EntityManager;
    logger: Logger;
    polygonPartsPayload: PolygonPartsPayload;
  }): Promise<void> {
    const {
      entityManager,
      entitiesMetadata: {
        entitiesNames: {
          history: { databaseObjectQualifiedName: partsEntityQualifiedName },
        },
      },
      logger,
      polygonPartsPayload,
    } = context;
    logger.debug({ msg: 'Inserting polygon parts data' });

    const insertPartsData = payloadToInsertPartsDataToHistory(polygonPartsPayload, this.applicationConfig.arraySeparator);

    try {
      const part = entityManager.getRepository(History);
      setRepositoryTablePath(part, partsEntityQualifiedName);
      await part.save(insertPartsData, { chunk: this.applicationConfig.chunkSize });
    } catch (error) {
      const errorMessage = `Could not insert polygon parts data to table '${partsEntityQualifiedName}'`;
      logger.error({ msg: errorMessage, err: error });
      throw error;
    }
  }

  private async truncateEntities(context: {
    entityManager: EntityManager;
    logger: Logger;
    entitiesMetadata: EntitiesMetadataWithoutValidations;
  }): Promise<void> {
    const { entityManager, logger, entitiesMetadata } = context;
    const { entitiesNames } = entitiesMetadata;
    logger.debug({ msg: `Truncating entities` });

    await Promise.all(
      Object.values<EntityNames>({ ...entitiesNames }).map(async ({ databaseObjectQualifiedName, entityName }) => {
        try {
          await this.truncateEntity(entityManager, entityName);
        } catch (error) {
          const errorMessage = `Could not truncate table '${databaseObjectQualifiedName}' `;
          logger.error({ msg: errorMessage, err: error });
          throw error;
        }
      })
    );
  }

  private async truncateEntity(entityManager: EntityManager, entityName: EntityName): Promise<void> {
    await entityManager.query(`TRUNCATE ${entityName} RESTART IDENTITY CASCADE;`);
  }
}
