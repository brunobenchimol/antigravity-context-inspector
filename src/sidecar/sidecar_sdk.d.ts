declare module "sidecar_sdk" {
  export class SidecarApp {
    constructor();
    page(path: string, handler: () => string | Promise<string>): void;
    api<TReq = Record<string, unknown>, TRes = unknown>(
      path: string,
      handler: (data: TReq) => TRes | Promise<TRes>,
    ): void;
    run(): void;
  }
}