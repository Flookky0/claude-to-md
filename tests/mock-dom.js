export function createMockDocument() {
  class MockNode {
    constructor(nodeType, tagName = '') {
      this.nodeType = nodeType;
      this.tagName = tagName.toUpperCase();
      this.children = [];
      this.className = '';
      this.id = '';
      this.href = '';
      this.open = false;
      this._text = '';
    }
    get textContent() {
      if (this.nodeType === 3) return this._text;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v);
      if (this.nodeType === 1) this.children = [new MockText(this._text)];
    }
    get lastElementChild() {
      for (let i = this.children.length - 1; i >= 0; i--) {
        if (this.children[i].nodeType === 1) return this.children[i];
      }
      return null;
    }
    appendChild(node) {
      this.children.push(node);
      return node;
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    addEventListener() {}
  }

  class MockText extends MockNode {
    constructor(text) {
      super(3);
      this._text = String(text);
    }
  }

  return {
    createElement: (tag) => new MockNode(1, tag),
    createTextNode: (text) => new MockText(text),
  };
}

export function walkDom(node, fn) {
  fn(node);
  for (const child of node.children ?? []) walkDom(child, fn);
}
