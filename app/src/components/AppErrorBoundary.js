import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';

// Catches a crash anywhere below it and shows one plain screen with one
// button, instead of a blank screen. "Tap to try again" remounts everything
// below (children render under key={attempt}); if it crashes again, this
// screen simply comes back.
export default class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, attempt: 0 };
    this.retry = this.retry.bind(this);
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('App crashed:', error, info && info.componentStack);
  }

  retry() {
    this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));
  }

  render() {
    if (this.state.error) {
      return (
        <View style={styles.screen}>
          <Text style={styles.title} accessibilityRole="header">Something went wrong.</Text>
          <TouchableOpacity
            style={styles.button}
            onPress={this.retry}
            accessibilityRole="button"
            accessibilityLabel="Tap to try again"
          >
            <Text style={styles.buttonText}>Tap to try again</Text>
          </TouchableOpacity>
        </View>
      );
    }
    return <React.Fragment key={this.state.attempt}>{this.props.children}</React.Fragment>;
  }
}

const styles = StyleSheet.create({
  screen: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, backgroundColor: '#FFFFFF' },
  title: { fontSize: 24, fontWeight: '700', color: '#222222', textAlign: 'center', marginBottom: 24 },
  button: {
    minHeight: 56, minWidth: 240, paddingHorizontal: 32, borderRadius: 12,
    backgroundColor: '#E91E63', alignItems: 'center', justifyContent: 'center',
  },
  buttonText: { fontSize: 18, fontWeight: '700', color: '#FFFFFF' },
});
