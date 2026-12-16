// Compatibility is applied at tools/list, after the canonical schema has
// already been scoped for the application session's enabled components.
export function projectToolList(tools, mode) {
  if (mode !== 'relaxed') return tools;
  return tools.map(tool => {
    const { inputSchema } = tool;
    if (tool.name === 'windows_computer_use_health') {
      const { properties, ...schema } = inputSchema;
      return { ...tool, inputSchema: schema };
    }
    if (tool.name !== 'windows_computer_use_batch') return tool;
    const schema = structuredClone(inputSchema);
    const { steps, testCase } = schema.properties;
    for (const object of [steps.items.properties.arguments, testCase.properties.parameters, testCase.properties.values]) {
      if (object?.additionalProperties === true) delete object.additionalProperties;
    }
    return { ...tool, inputSchema: schema };
  });
}
