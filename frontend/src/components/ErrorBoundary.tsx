import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("CoDesk UI error boundary caught:", error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    if (this.state.error) {
      return (
        <main className="cd-loading-screen">
          <section className="cd-card" role="alert">
            <h1 className="cd-card-title">界面发生意外错误</h1>
            <p className="cd-muted">{this.state.error.message}</p>
            <div className="cd-actions">
              <button
                type="button"
                className="cd-btn cd-btn--primary"
                onClick={this.handleReset}
              >
                重新渲染界面
              </button>
            </div>
          </section>
        </main>
      );
    }
    return this.props.children;
  }
}
