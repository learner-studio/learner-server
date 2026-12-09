// The database's types, as Pikku generates them from db/postgres (`pikku all`, the functions package's prepare,
// writes them without a database). Type-only, so core still loads nothing from the functions package.
export type * from '../../../functions/.pikku/db/schema.gen.js'
