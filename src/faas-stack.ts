import {
  GoFunction,
  GoFunctionProps,
  ICommandHooks,
} from "@aws-cdk/aws-lambda-go-alpha";
import { CfnOutput, Duration, Fn, Stack, StackProps, Tags } from "aws-cdk-lib";
import {
  AuthorizationType,
  IResource,
  IRestApi,
  LambdaIntegration,
  LambdaIntegrationOptions,
  MethodOptions,
  RestApi,
} from "aws-cdk-lib/aws-apigateway";
import { ITable, Table } from "aws-cdk-lib/aws-dynamodb";
import { ISecurityGroup, IVpc, SecurityGroup, Vpc } from "aws-cdk-lib/aws-ec2";
import { Rule, RuleTargetInput, Schedule } from "aws-cdk-lib/aws-events";
import { LambdaFunction } from "aws-cdk-lib/aws-events-targets";
import { PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import {
  Architecture,
  FunctionUrlAuthType,
  HttpMethod,
  IEventSource,
  IFunction,
  InvokeMode,
  Runtime,
  StartingPosition,
} from "aws-cdk-lib/aws-lambda";
import {
  DynamoEventSource,
  DynamoEventSourceProps,
  SqsEventSource,
  SqsEventSourceProps,
} from "aws-cdk-lib/aws-lambda-event-sources";
import {
  NodejsFunction,
  NodejsFunctionProps,
} from "aws-cdk-lib/aws-lambda-nodejs";
import { ITopic } from "aws-cdk-lib/aws-sns";
import { IQueue, Queue } from "aws-cdk-lib/aws-sqs";

import { Construct } from "constructs";
import { assign, camelCase, upperFirst } from "lodash";
import { hostname, userInfo } from "os";
import { join } from "path";

const cwd = process.cwd();

interface FaasProps {
  runtime?: Runtime; // better to use `NodejsFunctionProps`
}

export type PartialGoFunctionProps = Partial<GoFunctionProps>;

export interface UnifiedFunctionProps {
  go?: PartialGoFunctionProps;
  node?: NodejsFunctionProps;
}

type FunctionPropsUnion = NodejsFunctionProps | UnifiedFunctionProps;

export class FaasStack extends Stack {
  vpc?: IVpc;
  private api: IRestApi;
  private apiName: string;
  resourceCache: { [key: string]: { [key: string]: IResource } } = {};
  functionCache: { [key: string]: IFunction } = {};
  queueCache: { [key: string]: IQueue } = {};
  tableCache: { [key: string]: ITable } = {};
  securityGroups: ISecurityGroup[] = [];
  corsConfigured = new Set<string>();
  oneRoleForAll: Role;

  constructor(
    scope: Construct,
    id: string,
    props?: StackProps,
    private service?: string,
    private stage?: string,
    private faasProps?: FaasProps,
  ) {
    super(scope, id, props);

    this.vpc = this.findVpc();
    this.switchToPublicGateway();
    this.oneRoleForAll = new Role(this, "OneRoleForAll", {
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
    });

    this.createOutput("DeployedAt", `${userInfo().username}@${hostname()}`);
  }

  findVpc(): IVpc | undefined {
    return undefined;
  }

  switchToPublicGateway() {
    const importedPublicGateway = RestApi.fromRestApiAttributes(
      this,
      "ImportedPublicGateway",
      {
        restApiId: Fn.importValue("PublicGatewayId"),
        rootResourceId: Fn.importValue("PublicGatewayRootResourceId"),
      },
    );

    this.switchGateway(importedPublicGateway, "public");
  }

  switchToPrivateGateway() {
    const importedPrivateGateway = RestApi.fromRestApiAttributes(
      this,
      "ImportedPrivateGateway",
      {
        restApiId: Fn.importValue("PrivateGatewayId"),
        rootResourceId: Fn.importValue("PrivateGatewayRootResourceId"),
      },
    );

    this.switchGateway(importedPrivateGateway, "private");
  }

  switchGateway(api: IRestApi, apiName: string = "") {
    this.apiName = apiName;
    this.api = api;
  }

  getService() {
    return `faas-${this.service}`;
  }

  getStage() {
    return this.stage;
  }

  subscribe(
    eventSource: IEventSource | IEventSource[],
    funcName: string,
    opts?: NodejsFunctionProps,
  ) {
    const func = this.createFunction(funcName, opts);
    if (Array.isArray(eventSource)) {
      eventSource.forEach((e) => func.addEventSource(e));
    } else {
      func.addEventSource(eventSource);
    }
    return func;
  }

  addMethod(
    method: string,
    path: string,
    filename: string,
    funcProps?: FunctionPropsUnion,
    methodOpts?: MethodOptions,
  ) {
    const resources = path.split("/");
    const pathParams: string[] = [];
    let parent = this.api.root;
    for (const r of resources) {
      if (r.startsWith("{") && r.endsWith("}")) {
        pathParams.push(r.slice(1, -1));
      }
      parent = this.createResource(parent, r, path);
    }
    return this.createHandler(parent, method, filename, {
      funcProps,
      pathParams,
      methodOpts,
    });
  }

  createResource(parent: IResource, resourceName: string, targetPath: string) {
    const fullPath = join(parent.path, resourceName);
    const isLeaf = fullPath === `/${targetPath}`;
    const apiCache = (this.resourceCache[this.api.restApiId] =
      this.resourceCache[this.api.restApiId] || {});
    const cached = (apiCache[fullPath] =
      apiCache[fullPath] || parent.addResource(resourceName));
    if (isLeaf && !this.corsConfigured.has(cached.resourceId)) {
      cached.addCorsPreflight({
        allowOrigins: ["*"],
        allowMethods: [
          "GET",
          "POST",
          "PUT",
          "PATCH",
          "DELETE",
          "OPTIONS",
          "HEAD",
        ],
        allowHeaders: ["*"],
      });
      this.corsConfigured.add(cached.resourceId);
    }
    return cached;
  }

  createHandler(
    parent: IResource,
    httpMethod: string,
    filename: string,
    opts?: {
      funcProps?: FunctionPropsUnion;
      pathParams?: string[];
      methodOpts?: MethodOptions;
    },
  ) {
    let func: IFunction;

    if (!isUnifiedFunctionProps(opts?.funcProps)) {
      // for backward compatibility
      func = this.createFunction(
        filename,
        opts?.funcProps as NodejsFunctionProps,
      );
    } else if (opts?.funcProps?.hasOwnProperty("go")) {
      func = this.createGoFunction(filename, opts?.funcProps.go);
    } else if (opts?.funcProps?.hasOwnProperty("node")) {
      func = this.createFunction(filename, opts?.funcProps.node);
    } else {
      throw new Error("funcProps is required");
    }
    const method = this.createMethod(parent, httpMethod, func, {
      pathParams: opts?.pathParams,
      methodOpts: opts?.methodOpts,
    });
    return { func, method };
  }

  createMethod(
    parent: IResource,
    httpMethod: string,
    func: IFunction,
    opts?: { pathParams?: string[]; methodOpts?: MethodOptions },
  ) {
    const pathParams = opts?.pathParams || [];
    const methodParams = this.makeMethodCacheOptions(
      httpMethod,
      pathParams,
      opts?.methodOpts?.requestParameters,
    );
    return parent.addMethod(
      httpMethod,
      new LambdaIntegration(func, {
        ...this.makeLambdaCacheOptions(
          func.node.id,
          httpMethod,
          methodParams.requestParameters,
        ),
      }),
      Object.assign({}, opts?.methodOpts, methodParams),
    );
  }

  get(
    path: string,
    filename: string,
    funcProps?: FunctionPropsUnion,
    methodOpts?: MethodOptions,
  ) {
    return this.addMethod(
      "GET",
      this.prefix(path),
      filename,
      funcProps,
      methodOpts,
    );
  }

  put(
    path: string,
    filename: string,
    funcProps?: FunctionPropsUnion,
    methodOpts?: MethodOptions,
  ) {
    return this.addMethod(
      "PUT",
      this.prefix(path),
      filename,
      funcProps,
      methodOpts,
    );
  }

  post(
    path: string,
    filename: string,
    funcProps?: FunctionPropsUnion,
    methodOpts?: MethodOptions,
  ) {
    return this.addMethod(
      "POST",
      this.prefix(path),
      filename,
      funcProps,
      methodOpts,
    );
  }

  postStream(
    path: string,
    filename: string,
    funcProps?: FunctionPropsUnion,
    methodOpts?: MethodOptions,
  ) {
    const method = this.addMethod(
      "POST",
      this.prefix(path),
      filename,
      funcProps,
      methodOpts,
    );
    const func = method.func as NodejsFunction;
    func.addFunctionUrl({
      authType: FunctionUrlAuthType.NONE,
      invokeMode: InvokeMode.RESPONSE_STREAM,
      cors: {
        allowedOrigins: ["*"],
        allowedMethods: [HttpMethod.ALL],
        allowedHeaders: ["*"],
      },
    });

    return method;
  }

  del(
    path: string,
    filename: string,
    funcProps?: FunctionPropsUnion,
    methodOpts?: MethodOptions,
  ) {
    return this.addMethod(
      "DELETE",
      this.prefix(path),
      filename,
      funcProps,
      methodOpts,
    );
  }

  patch(
    path: string,
    filename: string,
    funcProps?: FunctionPropsUnion,
    methodOpts?: MethodOptions,
  ) {
    return this.addMethod(
      "PATCH",
      this.prefix(path),
      filename,
      funcProps,
      methodOpts,
    );
  }

  isMainGateway() {
    return ["public", "private"].includes(this.apiName);
  }

  prefix(path: string) {
    if (path.startsWith("/")) {
      path = path.slice(1);
    }
    // for subgateway, the path will be mapped to the root path like `/partner`, so we don't need to prepend service prefix
    if (!this.isMainGateway()) {
      return path;
    }
    return `${this.service}/${path}`;
  }

  createWarmer(functions: IFunction[], props: NodejsFunctionProps = {}) {
    functions.sort();
    const warmer = this.createFunction("faas-stack/warmer.ts", {
      ...props,
      environment: {
        FUNCTION_LIST: functions.map((f) => f.functionName).join(","),
        ...props.environment,
      },
    });
    warmer.addToRolePolicy(
      new PolicyStatement({
        resources: ["*"],
        actions: ["lambda:InvokeFunction"],
      }),
    );

    const eventRule = new Rule(this, "Every5m", {
      schedule: Schedule.rate(Duration.minutes(5)),
    });
    eventRule.addTarget(
      new LambdaFunction(warmer, {
        event: RuleTargetInput.fromObject({ message: "time to go" }),
      }),
    );
  }

  makeLambdaCacheOptions(
    functionName: string,
    httpMethod: string,
    methodParams: MethodOptions["requestParameters"],
  ): LambdaIntegrationOptions {
    if (httpMethod !== "GET") {
      return { allowTestInvoke: false };
    }
    return {
      cacheNamespace: `${this.service}-${functionName}`,
      cacheKeyParameters: Object.keys(methodParams || {}),
      requestParameters: makeRequestParameters(methodParams),
      allowTestInvoke: false,
    };
  }

  makeMethodCacheOptions(
    httpMethod: string,
    pathParams: string[],
    override?: MethodOptions["requestParameters"],
  ): MethodOptions {
    if (httpMethod !== "GET") return {};
    return {
      requestParameters: {
        ...makeMethodParameters(pathParams),
        ...override,
      },
    };
  }

  createSecurityGroups() {
    if (!this.vpc) return;
    if (0 < this.securityGroups.length) return this.securityGroups;
    const sg = new SecurityGroup(this, "SecurityGroup", {
      vpc: this.vpc,
      securityGroupName: `${capitalize(this.service)}SecurityGroup`,
    });
    this.securityGroups = [sg];
    return this.securityGroups;
  }

  createFunction(filename: string, options?: NodejsFunctionProps) {
    if (this.functionCache[filename]) return this.functionCache[filename];

    const role = this.oneRoleForAll;
    const name = capitalizeFilename(filename);
    options = options || {};
    const functionName = `${capitalize(this.service)}${name}`;
    const func = new NodejsFunction(this, `Function${name}`, {
      role,
      ...options,
      functionName,
      runtime:
        options.runtime ?? this.faasProps?.runtime ?? Runtime.NODEJS_22_X,
      entry: entry(filename),
      handler: options.handler ?? "handler",
      description: options.description ?? functionName,
      vpc: this.vpc,
      events: options.events,
      securityGroups: options.securityGroups ?? this.createSecurityGroups(),
      environment: assign(
        {},
        {
          NODE_OPTIONS: "--enable-source-maps",
        },
        options.environment,
      ),
      memorySize: options.memorySize ?? 512,
      timeout: options.timeout ?? Duration.seconds(10),
      architecture: options.architecture ?? Architecture.ARM_64,
      bundling: {
        sourceMap: true,
        commandHooks: options.bundling?.commandHooks,
        target: options.bundling?.target ?? "es2020",
        externalModules: [
          ...defaultExternalModules(),
          ...(options.bundling?.externalModules ?? []),
        ],
        nodeModules: [...(options.bundling?.nodeModules ?? [])],
      },
    });
    Tags.of(func).add("Application", this.getService(), {
      includeResourceTypes: ["AWS::Lambda::Function"],
    });
    Tags.of(func).add("Name", functionName, {
      includeResourceTypes: ["AWS::Lambda::Function"],
    });

    this.functionCache[filename] = func;
    return func;
  }

  createGoFunction(
    filename: string,
    options?: PartialGoFunctionProps,
  ): IFunction {
    if (this.functionCache[filename]) return this.functionCache[filename];

    const role = this.oneRoleForAll;
    const name = capitalizeFilename(filename);
    options = options || { entry: filename };
    const functionName = `${capitalize(this.service)}${name}`;
    const func = new GoFunction(this, `Function${name}`, {
      ...options,
      entry: goEntry(filename),
      functionName,
      description: options?.description ?? functionName,
      vpc: this.vpc,
      securityGroups: options?.securityGroups ?? this.createSecurityGroups(),
      environment: assign({}, options.environment),
      memorySize: options?.memorySize ?? 512,
      timeout: options?.timeout ?? Duration.seconds(10),
      architecture: options?.architecture ?? Architecture.ARM_64,
      runtime: Runtime.PROVIDED_AL2023,
      bundling: withGoVendoring({
        goBuildFlags: ['-ldflags "-s -w"'],
        ...options?.bundling,
      }),
    });

    Tags.of(func).add("Application", this.getService(), {
      includeResourceTypes: ["AWS::Lambda::Function"],
    });
    Tags.of(func).add("Name", functionName, {
      includeResourceTypes: ["AWS::Lambda::Function"],
    });

    this.functionCache[filename] = func;
    return func;
  }

  createOutput(name: string, value: string) {
    new CfnOutput(this, name, { value, description: new Date().toISOString() });
  }

  createExportedOutput(globallyUniqueName: string, value: string) {
    new CfnOutput(this, globallyUniqueName, {
      value,
      exportName: globallyUniqueName,
      description: new Date().toISOString(),
    });
  }

  findPublicAuthorizer() {
    return {
      authorizerId: Fn.importValue("PublicAuthorizerId"),
      authorizationType: AuthorizationType.CUSTOM,
    };
  }

  subscribeSqs(
    queue: IQueue,
    handlerName: string | { filename?: string },
    funcProps?: NodejsFunctionProps,
    eventProps?: Partial<SqsEventSourceProps>,
  ) {
    if (typeof handlerName !== "string") {
      handlerName = handlerName.filename!;
    }
    return this.subscribe(
      makeSqsEvent(queue, eventProps),
      handlerName,
      funcProps,
    );
  }

  subscribeDdbStream(
    streamArnOrTable: string | ITable,
    handlerName: string | { filename?: string },
    funcProps?: NodejsFunctionProps,
    eventProps?: Partial<DynamoEventSourceProps>,
  ) {
    if (typeof handlerName !== "string") {
      handlerName = handlerName.filename!;
    }
    return this.subscribe(
      this.findDdbStream(streamArnOrTable, eventProps),
      handlerName,
      funcProps,
    );
  }

  schedule(
    schedule: Schedule,
    handlerName: string | { filename?: string },
    props?: NodejsFunctionProps,
  ) {
    if (typeof handlerName !== "string") {
      handlerName = handlerName.filename!;
    }
    const func = this.createFunction(handlerName, props);
    new Rule(this, handlerName, { schedule }).addTarget(
      new LambdaFunction(func),
    );
    return func;
  }

  findDdbTable(
    tableName: string,
    {
      globalIndexes,
      tableStreamArn,
    }: { globalIndexes?: string[]; tableStreamArn?: string } = {},
  ) {
    if (this.tableCache[tableName]) return this.tableCache[tableName];

    const table = Table.fromTableAttributes(this, "ImportedTable", {
      tableName,
      globalIndexes,
      tableStreamArn,
    });
    this.tableCache[tableName] = table;
    return table;
  }

  importQueue(partialQueueName: string, id?: string) {
    if (this.queueCache[partialQueueName])
      return this.queueCache[partialQueueName];

    const queue = Queue.fromQueueArn(
      this,
      id ?? `ImportedQueue${capitalize(camelCase(partialQueueName))}`,
      this.sqsArn(partialQueueName),
    );
    this.queueCache[partialQueueName] = queue;
    return queue;
  }

  findDdbStream(
    streamArnOrTable: string | ITable,
    props?: Partial<DynamoEventSourceProps>,
  ) {
    let table: ITable;
    if (typeof streamArnOrTable === "string") {
      // 'arn:aws:dynamodb:{region}:{accountNumber}:table/{tableName}/stream/{dateTime}'
      const [, tableName] = streamArnOrTable.split("/");
      table = Table.fromTableAttributes(this, `ImportedTable${tableName}`, {
        tableName,
        tableStreamArn: streamArnOrTable,
      });
    } else {
      table = streamArnOrTable;
    }
    return makeDynamoEvent(table, props);
  }

  sqsArn(partialQueueName: string) {
    return `arn:aws:sqs:${this.getRegion()}:${this.getAccountId()}:faas-${this.service}-${partialQueueName}`;
  }

  // Preferred environment
  // override these simple methods for your convenience

  getRegion() {
    return ensureEnv("AWS_REGION");
  }

  getAccountId() {
    return ensureEnv("AWS_ACCOUNT_ID");
  }
}

function ensureEnv(env: string): string {
  if (!process.env[env]) {
    throw new Error(`Environment variable ${env} is not set`);
  }
  return process.env[env];
}

function entry(filename: string) {
  if (filename.startsWith("faas-stack")) {
    const basename = filename.split("/").slice(-1)[0];
    return `${__dirname}/../src/${basename}`;
  }
  return `${cwd}/src/${filename}`;
}

function goEntry(dirname: string) {
  if (dirname.startsWith("faas-stack")) {
    const basename = dirname.split("/").slice(-1)[0];
    return `${__dirname}/../go/${basename}`;
  }
  return `${cwd}/go/${dirname}`;
}

function capitalizeFilename(filename: string) {
  return capitalize(filename.replace(/\.ts$/, ""));
}

function capitalize(str: string = "") {
  return upperFirst(camelCase(str));
}

function forAws(v3: boolean = true) {
  return ["@aws-sdk/*"];
}

function defaultExternalModules() {
  return [...forAws()];
}

function makeRequestParameters(
  methodParams: MethodOptions["requestParameters"],
) {
  methodParams = methodParams || {};
  return Object.keys(methodParams)
    .filter((k) => k.startsWith("method.request."))
    .reduce(
      (acc, k) => {
        const newKey = k.replace("method.request.", "integration.request.");
        acc[newKey] = k;
        return acc;
      },
      {} as { [key: string]: string },
    );
}

function makeMethodParameters(pathParams: string[]) {
  return pathParams.reduce(
    (acc, p) => {
      acc[`method.request.path.${p}`] = true;
      return acc;
    },
    {} as { [key: string]: boolean },
  );
}

function withGoVendoring(
  bundling: GoFunctionProps["bundling"] | undefined,
): GoFunctionProps["bundling"] {
  const defaultHooks: ICommandHooks = {
    beforeBundling: (dir: string) => [
      `cd "${dir}" && go mod tidy && gowork="$(go env GOWORK)" && if [ -n "$gowork" ] && [ "$gowork" != "off" ]; then go work vendor; else go mod vendor; fi`,
    ],
    afterBundling: () => [],
  };

  if (!bundling) {
    return { commandHooks: defaultHooks };
  }

  if (!bundling.commandHooks) {
    return { ...bundling, commandHooks: defaultHooks };
  }

  const existingHooks = bundling.commandHooks;
  const mergedHooks: ICommandHooks = {
    beforeBundling: (inputDir: string, outputDir: string) => [
      ...defaultHooks.beforeBundling(inputDir, outputDir),
      ...existingHooks.beforeBundling(inputDir, outputDir),
    ],
    afterBundling: (inputDir: string, outputDir: string) => [
      ...existingHooks.afterBundling(inputDir, outputDir),
      ...defaultHooks.afterBundling(inputDir, outputDir),
    ],
  };

  return { ...bundling, commandHooks: mergedHooks };
}

export function makeDynamoEvent(
  table: ITable,
  props?: Partial<DynamoEventSourceProps>,
) {
  return new DynamoEventSource(table, {
    startingPosition: StartingPosition.LATEST,
    reportBatchItemFailures: true,
    ...props,
  });
}

export function makeSqsEvent(
  queue: IQueue,
  props?: Partial<SqsEventSourceProps>,
) {
  let batchSize = props?.batchSize;
  if (props?.maxBatchingWindow) {
    batchSize = 500;
  }
  return new SqsEventSource(queue, {
    batchSize,
    reportBatchItemFailures: true,
    ...props,
  });
}

export function canPublish(fn: IFunction, topic: ITopic) {
  topic.grantPublish(fn);
}

export function canSend(fn: IFunction, queue: IQueue) {
  queue.grantSendMessages(fn);
}

function isUnifiedFunctionProps(
  props?: FunctionPropsUnion,
): props is UnifiedFunctionProps {
  return props?.hasOwnProperty("go") || props?.hasOwnProperty("node") || false;
}
