# Production restart fallback

The main backend runs one PM2 process with the schedulers and queue consumers. Keep the primary upstream on loopback. When it refuses a connection, Nginx can connect to a systemd socket while the API starts. The service checks health for about 17 seconds before forwarding to the same backend. The listener stays active when the proxy exits after one idle second.

## Install on Ubuntu with systemd 255

Run as root from this directory. Check that the API listens on 127.0.0.1 port 3000 and that the Nginx worker uses www-data. Save the current site configuration outside the Nginx include directories.

```sh
systemd-analyze verify lng-web-restart.socket lng-web-restart.service
install -m 0644 lng-web-restart.socket lng-web-restart.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now lng-web-restart.socket
runuser -u www-data -- curl -fsS --max-time 6 --unix-socket /run/lng-web-restart.sock http://localhost/api/mapping/health
install -m 0644 lng-web-upstream.conf /etc/nginx/conf.d/
```

In both the API and Socket.IO locations, replace the direct proxy_pass with the following directives. Preserve the existing headers and timeouts. Keep /health direct for monitoring.

```nginx
proxy_pass http://lng_web_backend;
proxy_next_upstream error;
proxy_next_upstream_tries 2;
```

Run `nginx -t && systemctl reload nginx`. Check the API health endpoint and Socket.IO polling handshake through Nginx. Confirm the socket is active and the proxy exits after draining. The deployment workflow still checks the primary API directly.

Do not enable the non_idempotent retry option. Requests already handed to a backend can fail during shutdown. Established WebSockets still reconnect. The backlog is bounded and a sustained outage can still produce errors.

## Rollback

Restore the saved site configuration, remove the upstream include and run `nginx -t && systemctl reload nginx`. Verify the direct API and Socket.IO routes before disabling the socket with `systemctl disable --now lng-web-restart.socket` and stopping the service. Remove the two unit files and run `systemctl daemon-reload`.
