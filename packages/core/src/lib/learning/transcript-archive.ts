export async function verifyHindsightArchiveOnlyConfig(
  config: { baseUrl: string; bank: string; fetchImpl?: (input: string, init?: RequestInit) => Promise<Response> },
): Promise<void> {
  const fetchImpl = config.fetchImpl ?? fetch
  const root = `${config.baseUrl}/v1/default/banks/${encodeURIComponent(config.bank)}`
  const [versionResponse, configResponse] = await Promise.all([
    fetchImpl(`${config.baseUrl}/version`, { signal: AbortSignal.timeout(5_000) }),
    fetchImpl(`${root}/config`, { signal: AbortSignal.timeout(5_000) }),
  ])
  if (!versionResponse.ok || !configResponse.ok) throw new Error('Hindsight archive safety configuration is unavailable')
  const version = await versionResponse.json() as {
    api_version?: unknown
    features?: { observations?: unknown; bank_config_api?: unknown; store_document_text?: unknown }
  }
  const bank = await configResponse.json() as { config?: Record<string, unknown> }
  const effective = bank.config ?? {}
  const safe = version.api_version === '0.9.2'
    && version.features?.observations === false
    && version.features?.bank_config_api === false
    && version.features?.store_document_text === true
    && effective.retain_extraction_mode === 'chunks'
    && effective.store_document_text === true
    && effective.enable_observations === false
    && effective.enable_auto_consolidation === false
  if (!safe) throw new Error('Hindsight refused: effective archive-only/no-LLM safety settings do not match the pinned contract')
}
