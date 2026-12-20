import { useCallback, useEffect, useState } from 'react';
import { Mail, MessageSquare, Bell, RefreshCw } from 'lucide-react';
import apiClient, { getErrorMessage } from '../lib/api';

export default function NotificationSettings() {
  const [settings, setSettings] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await apiClient.get('/api/admin/notification-settings');
      setSettings(response.data);
    } catch (err) {
      setError(getErrorMessage(err, 'Failed to load notification settings'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const chip = (ok, okText, offText) => (
    <span className={`inline-flex px-3 py-1 rounded-full text-xs font-semibold ${ok ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
      {ok ? okText : offText}
    </span>
  );

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 to-slate-100 p-6 pt-24">
      <div className="max-w-4xl mx-auto">
        <div className="mb-8 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
          <div>
            <h1 className="text-4xl font-bold text-gray-900 flex items-center gap-3">
              <div className="p-3 bg-purple-100 rounded-full">
                <Bell className="h-8 w-8 text-purple-600" />
              </div>
              Notification Settings
            </h1>
            <p className="text-gray-600 mt-3 text-lg">
              Check which notification channels are enabled on the backend.
            </p>
          </div>
          <button
            type="button"
            onClick={loadSettings}
            disabled={loading}
            className="inline-flex items-center gap-2 px-4 py-2 bg-white border border-gray-200 rounded-xl text-gray-700 font-semibold hover:border-purple-400 disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        {error && (
          <div className="mb-6 p-4 bg-red-50 border border-red-200 rounded-lg text-red-700">
            {error}
          </div>
        )}

        {loading && !settings ? (
          <div className="text-center py-16 text-gray-500">Loading notification settings...</div>
        ) : settings ? (
          <div className="space-y-6">
            <div className="bg-white rounded-lg shadow-md p-8 border border-gray-100">
              <h2 className="text-2xl font-bold text-gray-900 mb-6 flex items-center gap-2">
                <Mail className="h-6 w-6 text-blue-600" />
                Email Notifications
              </h2>
              <div className="space-y-3 text-sm text-gray-700">
                <p className="flex items-center justify-between gap-4">
                  <span>SMTP delivery</span>
                  {chip(settings.emailConfigured, 'Configured', 'Not configured')}
                </p>
                <p><strong>SMTP host:</strong> {settings.smtpHost}:{settings.smtpPort}</p>
                <p><strong>Admin recipient:</strong> {settings.adminEmail || 'Not set'}</p>
              </div>
            </div>

            <div className="bg-white rounded-lg shadow-md p-8 border border-gray-100">
              <h2 className="text-2xl font-bold text-gray-900 mb-6 flex items-center gap-2">
                <MessageSquare className="h-6 w-6 text-green-600" />
                SMS Notifications (Twilio)
              </h2>
              <div className="space-y-3 text-sm text-gray-700">
                <p className="flex items-center justify-between gap-4">
                  <span>Twilio delivery</span>
                  {chip(settings.smsConfigured, 'Configured', 'Not configured')}
                </p>
                <p className="flex items-center justify-between gap-4">
                  <span>SMS alerts enabled</span>
                  {chip(settings.enableSmsAlerts, 'Enabled', 'Disabled')}
                </p>
                <p><strong>Admin phone:</strong> {settings.adminPhone || 'Not set'}</p>
              </div>
            </div>

            <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-sm text-blue-800">
              <p className="font-semibold mb-1">These values come from backend environment variables.</p>
              <p>
                To change SMTP, Twilio, or recipient details, update the backend environment and restart
                the service. Secrets are never sent to the browser.
              </p>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
