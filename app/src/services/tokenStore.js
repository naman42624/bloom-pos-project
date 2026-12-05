import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createTokenStore } from '../utils/tokenStoreCore';

const isPhone = Platform.OS !== 'web';
let secure = null;
if (isPhone) {
  // Never loaded on web.
  secure = require('expo-secure-store');
}

const store = createTokenStore({ secure, legacy: AsyncStorage, isPhone });

export const { readToken, saveToken, clearToken } = store;
export default store;
