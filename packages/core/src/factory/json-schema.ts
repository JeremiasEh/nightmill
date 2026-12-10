import { z } from "zod";
import { FACTORY_SCHEMA_ID, FactoryInput } from "./schema.js";

/**
 * The JSON Schema for `factory.yaml`, for editors (autocompletion, inline
 * validation). Committed as `schemas/factory.schema.json`; a test keeps the
 * file in sync with the Zod schema.
 */
export function factoryJsonSchema(): Record<string, unknown> {
  const { $schema, ...rest } = z.toJSONSchema(FactoryInput, {
    io: "input",
    target: "draft-2020-12",
  });
  return { $schema, $id: FACTORY_SCHEMA_ID, ...rest };
}
