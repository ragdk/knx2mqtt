/** Selection stores direct location scopes, preserving a parent's own devices
 * when one of its descendants is deselected. No name-based device inference. */
export class LocationSelection {
  constructor(roots) {
    this.roots = roots;
    this.nodes = new Map();
    this.selected = new Set();
    const visit = node => {
      this.nodes.set(node.id, node);
      node.children.forEach(visit);
    };
    roots.forEach(visit);
  }

  scopes(id) {
    const node = this.nodes.get(id);
    const own = node.direct_devices.length || node.direct_destinations.length || !node.children.length;
    return [...(own ? [id] : []), ...node.children.flatMap(child => this.scopes(child.id))];
  }

  toggle(id, checked) {
    for (const scope of this.scopes(id)) {
      if (checked) this.selected.add(scope);
      else this.selected.delete(scope);
    }
  }

  state(id) {
    const scopes = this.scopes(id);
    const count = scopes.filter(scope => this.selected.has(scope)).length;
    return {checked: count === scopes.length, indeterminate: count > 0 && count < scopes.length};
  }

  addresses() {
    return new Set([...this.selected].flatMap(id => this.nodes.get(id).direct_destinations));
  }
}
