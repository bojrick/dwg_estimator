import React, { Component, ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { logError } from '../../utils/logger';

interface Props {
  children: ReactNode;
  fallbackTitle?: string;
  onReset?: () => void;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught error in component:', error, errorInfo);
    logError('runtime_error', error?.message || 'React render error', {
      error_type: error?.name || 'ReactErrorBoundary',
      stack: error?.stack,
      extra: errorInfo?.componentStack ? { componentStack: errorInfo.componentStack } : undefined,
    });
  }

  private handleReset = () => {
    this.setState({ hasError: false, error: null });
    if (this.props.onReset) {
      this.props.onReset();
    }
  };

  public render() {
    if (this.state.hasError) {
      return (
        <div className="h-full flex-1 flex flex-col items-center justify-center p-6 text-center bg-[#111315] text-zinc-100">
          <div className="w-12 h-12 rounded-2xl bg-amber-400/10 border border-amber-400/25 flex items-center justify-center mb-4">
            <AlertTriangle className="w-6 h-6 text-amber-400" />
          </div>
          <h2 className="text-base font-medium text-zinc-100 mb-1">
            {this.props.fallbackTitle || 'Viewer Encountered an Error'}
          </h2>
          <p className="text-xs text-zinc-400 max-w-sm mb-4">
            {this.state.error?.message || 'An unexpected rendering error occurred while loading this CAD view.'}
          </p>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={this.handleReset}
              className="px-4 py-2 min-h-[40px] sm:min-h-0 rounded-xl bg-zinc-100 hover:bg-white text-zinc-950 text-xs font-medium inline-flex items-center gap-2 transition"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Return to Plan Vault
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 min-h-[40px] sm:min-h-0 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-200 text-xs font-medium border border-zinc-800 transition"
            >
              Reload View
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

