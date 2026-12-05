import {
  IdentifierNode,
  OperationNodeTransformer,
  SchemableIdentifierNode,
  TableNode,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryResult,
  type RootOperationNode,
  type UnknownRow,
} from 'kysely'

/**
 * The framework's workflow tables, renamed onto `learner_workflow_*`
 * (migrations 0002 and 0004). Ported Learning code reads
 * `learner_workflow_runs` directly.
 *
 * Both spellings are mapped because the name reaches this plugin camelCased
 * or already snake_cased, depending on where CamelCasePlugin sits in the
 * plugin chain of the query that names it.
 */
const TABLES: Record<string, string> = {
  workflowRuns: 'learner_workflow_runs',
  workflow_runs: 'learner_workflow_runs',
  workflowStep: 'learner_workflow_steps',
  workflow_step: 'learner_workflow_steps',
  workflowStepHistory: 'learner_workflow_step_history',
  workflow_step_history: 'learner_workflow_step_history',
  workflowVersions: 'learner_workflow_versions',
  workflow_versions: 'learner_workflow_versions',
}

class RenameTables extends OperationNodeTransformer {
  protected override transformTable(node: TableNode): TableNode {
    const renamed = TABLES[node.table.identifier.name]
    if (!renamed) return super.transformTable(node)
    const identifier = IdentifierNode.create(renamed)
    return { ...node, table: { ...node.table, identifier } as SchemableIdentifierNode }
  }
}

export class WorkflowTablesPlugin implements KyselyPlugin {
  readonly #transformer = new RenameTables()
  transformQuery({ node }: PluginTransformQueryArgs): RootOperationNode {
    return this.#transformer.transformNode(node)
  }
  async transformResult({ result }: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return result
  }
}
