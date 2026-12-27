'use client';

import { Component } from 'react';

/**
 * Contains a crash: if anything inside throws while rendering, only this part
 * of the page goes away (or shows `fallback`). Wraps the extras that sit on
 * every page, so none of them can take the page down.
 */
export default class Guard extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    console.error(`[${this.props.name || 'guard'}]`, error);
    this.props.onError?.(error);
  }

  render() {
    return this.state.failed ? this.props.fallback ?? null : this.props.children;
  }
}
