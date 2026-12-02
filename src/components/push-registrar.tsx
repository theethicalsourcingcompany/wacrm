'use client';

import { useEffect } from 'react';
import { Capacitor } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';

export default function PushRegistrar() {
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    const setup = async () => {
      await PushNotifications.addListener('registration', async ({ value }) => {
        try {
          await fetch('/api/push/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: value, platform: 'android' }),
          });
        } catch (e) {
          console.error('Push token save failed', e);
        }
      });

      await PushNotifications.addListener('pushNotificationActionPerformed', (e) => {
        const url = e.notification.data?.url;
        if (url) window.location.href = url;
      });
            try {
        await PushNotifications.createChannel({
          id: 'wa_messages_v1',
          name: 'WhatsApp messages',
          description: 'New customer messages',
          importance: 5,
          visibility: 1,
          sound: 'wa_crm_tone.wav',
          vibration: true,
        });
      } catch (e) {
        console.error('Channel create failed', e);
      }

      const perm = await PushNotifications.requestPermissions();
      if (perm.receive === 'granted') {
        await PushNotifications.register();
      }
    };

    setup();
  }, []);

  return null;
}