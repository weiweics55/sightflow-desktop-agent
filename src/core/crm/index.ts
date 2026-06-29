// src/core/crm/index.ts
// CRM 客户端工厂 —— 本期默认本地 Mock；配置了真实 baseUrl 时可在此切到 HttpCrmClient。

export * from './crm-client'
export * from './mock-crm-client'

import { CrmClient, CrmConfig } from './crm-client'
import { MockCrmClient, MockCrmDeps } from './mock-crm-client'

export interface CreateCrmDeps extends MockCrmDeps {
  config?: CrmConfig
}

export function createCrmClient(deps: CreateCrmDeps): CrmClient {
  // TODO(后续): deps.config?.baseUrl 存在时返回 HttpCrmClient（按 D04 端点对接真实 CRM/AI）。
  // 本期统一返回 MockCrmClient，便于无后端时跑通端到端流程。
  return new MockCrmClient(deps)
}
