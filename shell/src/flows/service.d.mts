export function createFlowService(home: string, call: (method: string, params: Record<string,unknown>) => Promise<unknown>): (method:string,path:string,body:unknown)=>Promise<unknown>
