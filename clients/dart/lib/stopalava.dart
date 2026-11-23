/// Dart and Flutter client for Stopalava: database, auth, storage, realtime and Edge Functions.
library;

export 'src/auth.dart'
    show AuthClient, AuthChange, AuthEvent, MfaApi, AdminApi, Session, SessionStorage, MemorySessionStorage;
export 'src/client.dart' show Stopalava;
export 'src/errors.dart' show StopalavaException;
export 'src/functions.dart' show FunctionsClient;
export 'src/query.dart' show QueryBuilder, QueryResponse, Table;
export 'src/realtime.dart' show RealtimeClient, RealtimeChannel, RealtimeStatus, ChannelStatus;
export 'src/storage.dart' show StorageClient, BucketClient, TransformOptions;
export 'src/types.dart' show Json;
