declare module "pgpass" {
  type ConnectionInfo = { host?: string; port?: number; database?: string; user?: string };
  const pgpass: (info: ConnectionInfo, callback: (password: string | undefined) => void) => void;
  export default pgpass;
}
