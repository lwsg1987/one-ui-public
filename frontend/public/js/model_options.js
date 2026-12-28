import { backendLabel } from './config.js';

export function describeModel(model, backend) {
  const { id } = model;
  const label = model.name || id;
  const slash = id.indexOf('/');
  const prefix = slash > 0 ? id.slice(0, slash) : '';
  const separator = label.indexOf(' · ');
  const namedProvider = separator > 0 ? label.slice(0, separator) : '';
  const provider = model.providerName || namedProvider || model.provider || prefix || backendLabel(backend);
  const key = model.provider || prefix || provider;
  let name = label;
  if (namedProvider && (namedProvider === provider || namedProvider === key)) name = label.slice(separator + 3);
  else if (prefix && prefix === key && label === id) name = id.slice(slash + 1);
  return { id, key, provider, name: name || id, efforts: model.efforts };
}

export function modelCatalog(models, backend) {
  const groups = new Map();
  const byId = new Map();
  const labels = new Map();
  for (const model of models) {
    const item = describeModel(model, backend);
    if (!groups.has(item.key)) {
      groups.set(item.key, { key: item.key, provider: item.provider, items: [] });
      labels.set(item.provider, (labels.get(item.provider) || 0) + 1);
    }
    groups.get(item.key).items.push(item);
    byId.set(item.id, item);
  }
  for (const group of groups.values()) {
    if (labels.get(group.provider) > 1) group.provider += ` (${group.key})`;
    for (const item of group.items) item.provider = group.provider;
  }
  return { groups: [...groups.values()], byId };
}

export function effortOptions(model, selected, { efforts, defaultEffort }) {
  const available = model?.efforts?.length ? model.efforts : efforts;
  const list = available.length ? available : ['low', 'medium', 'high'];
  const target = [selected, defaultEffort].find((value) => list.includes(value)) || list[0];
  return { list, target };
}
