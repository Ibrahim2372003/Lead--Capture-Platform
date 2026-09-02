/** Spins up `app` on an ephemeral port, makes one real HTTP request, tears it down. */
export async function request(app, method, urlPath, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const { port } = server.address();
      const url = `http://localhost:${port}${urlPath}`;
      const options = {
        method,
        headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      };
      fetch(url, options)
        .then(async (res) => {
          const contentType = res.headers.get("content-type") || "";
          const payload = contentType.includes("application/json") ? await res.json().catch(() => null) : await res.text();
          server.close();
          resolve({ status: res.status, body: payload, headers: res.headers });
        })
        .catch((err) => {
          server.close();
          reject(err);
        });
    });
  });
}
