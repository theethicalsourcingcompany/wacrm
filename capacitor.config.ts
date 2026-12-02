import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.theethicalsourcingcompany.wacrm',
  appName: 'WA TESOCO',
  webDir: 'www',
  server: {
    url: 'https://wacrm--tesoco-wacrm.asia-southeast1.hosted.app',
    cleartext: false,
  },
};

export default config;