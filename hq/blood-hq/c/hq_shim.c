/* Native SQLite3 WAL + OS shim for blood-hq (hq.exe).
 * Dynamically loads winsqlite3.dll (Windows) or libsqlite3.so.0 / libsqlite3.dylib (Linux/macOS)
 * so we inherit full WAL + -shm reader support for T3's live 11+ GB statev2.sqlite
 * without bundling a 1.5 MB amalgamation or needing -dev headers.
 * Also provides tiny portable OS primitives: pid_alive, current_pid, file_mtime_ms,
 * exclusive lock-file creation (O_CREAT|O_EXCL), and hostname.
 */
#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE
#endif
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <errno.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <io.h>
#include <fcntl.h>
#include <sys/stat.h>
#else
#include <dlfcn.h>
#include <unistd.h>
#include <signal.h>
#include <fcntl.h>
#include <sys/stat.h>
#endif

typedef struct sqlite3 sqlite3;
typedef struct sqlite3_stmt sqlite3_stmt;

#define SQLITE_OK 0
#define SQLITE_ROW 100
#define SQLITE_DONE 101
#define SQLITE_NULL 5
#define SQLITE_OPEN_READONLY 0x00000001
#define SQLITE_OPEN_READWRITE 0x00000002
#define SQLITE_OPEN_CREATE 0x00000004
#define SQLITE_TRANSIENT ((void (*)(void *))(-1))

typedef int (*fn_open_v2)(const char *, sqlite3 **, int, const char *);
typedef int (*fn_close_v2)(sqlite3 *);
typedef int (*fn_busy_timeout)(sqlite3 *, int);
typedef int (*fn_exec)(sqlite3 *, const char *, int (*)(void *, int, char **, char **), void *, char **);
typedef int (*fn_prepare_v2)(sqlite3 *, const char *, int, sqlite3_stmt **, const char **);
typedef int (*fn_bind_text)(sqlite3_stmt *, int, const char *, int, void (*)(void *));
typedef int (*fn_bind_int64)(sqlite3_stmt *, int, int64_t);
typedef int (*fn_step)(sqlite3_stmt *);
typedef int (*fn_reset)(sqlite3_stmt *);
typedef int (*fn_clear_bindings)(sqlite3_stmt *);
typedef int (*fn_column_type)(sqlite3_stmt *, int);
typedef int64_t (*fn_column_int64)(sqlite3_stmt *, int);
typedef const unsigned char *(*fn_column_text)(sqlite3_stmt *, int);
typedef int (*fn_column_bytes)(sqlite3_stmt *, int);
typedef int (*fn_finalize)(sqlite3_stmt *);

static struct {
    int loaded;
    int ok;
    fn_open_v2 open_v2;
    fn_close_v2 close_v2;
    fn_busy_timeout busy_timeout;
    fn_exec exec;
    fn_prepare_v2 prepare_v2;
    fn_bind_text bind_text;
    fn_bind_int64 bind_int64;
    fn_step step;
    fn_reset reset;
    fn_clear_bindings clear_bindings;
    fn_column_type column_type;
    fn_column_int64 column_int64;
    fn_column_text column_text;
    fn_column_bytes column_bytes;
    fn_finalize finalize;
} g_sql = {0};

static int load_sqlite(void) {
    if (g_sql.loaded) return g_sql.ok;
    g_sql.loaded = 1;
#ifdef _WIN32
    HMODULE lib = LoadLibraryA("winsqlite3.dll");
    if (!lib) lib = LoadLibraryA("sqlite3.dll");
    if (!lib) return 0;
#define LOAD_SYM(field, name) do { FARPROC sym = GetProcAddress(lib, name); if (!sym) return 0; memcpy(&g_sql.field, &sym, sizeof(g_sql.field)); } while (0)
#else
#ifdef __APPLE__
    void *lib = dlopen("libsqlite3.dylib", RTLD_LAZY);
#else
    void *lib = dlopen("libsqlite3.so.0", RTLD_LAZY);
    if (!lib) lib = dlopen("libsqlite3.so", RTLD_LAZY);
#endif
    if (!lib) return 0;
#define LOAD_SYM(field, name) do { *(void **)(&g_sql.field) = dlsym(lib, name); if (!g_sql.field) return 0; } while (0)
#endif
    LOAD_SYM(open_v2, "sqlite3_open_v2");
    LOAD_SYM(close_v2, "sqlite3_close_v2");
    LOAD_SYM(busy_timeout, "sqlite3_busy_timeout");
    LOAD_SYM(exec, "sqlite3_exec");
    LOAD_SYM(prepare_v2, "sqlite3_prepare_v2");
    LOAD_SYM(bind_text, "sqlite3_bind_text");
    LOAD_SYM(bind_int64, "sqlite3_bind_int64");
    LOAD_SYM(step, "sqlite3_step");
    LOAD_SYM(reset, "sqlite3_reset");
    LOAD_SYM(clear_bindings, "sqlite3_clear_bindings");
    LOAD_SYM(column_type, "sqlite3_column_type");
    LOAD_SYM(column_int64, "sqlite3_column_int64");
    LOAD_SYM(column_text, "sqlite3_column_text");
    LOAD_SYM(column_bytes, "sqlite3_column_bytes");
    LOAD_SYM(finalize, "sqlite3_finalize");
#undef LOAD_SYM
    g_sql.ok = 1;
    return 1;
}

static char *dup_cstr(const uint8_t *ptr, size_t len) {
    if (!ptr) return NULL;
    char *buf = (char *)malloc(len + 1);
    if (!buf) return NULL;
    if (len > 0) memcpy(buf, ptr, len);
    buf[len] = '\0';
    return buf;
}

int64_t hq_sql_open_ro(const uint8_t *path_ptr, size_t path_len) {
    if (!load_sqlite() || !path_ptr || path_len == 0) return 0;
    char *path = dup_cstr(path_ptr, path_len);
    if (!path) return 0;
    sqlite3 *db = NULL;
    int rc = g_sql.open_v2(path, &db, SQLITE_OPEN_READONLY, NULL);
    free(path);
    if (rc != SQLITE_OK || !db) {
        if (db) g_sql.close_v2(db);
        return 0;
    }
    g_sql.busy_timeout(db, 1000);
    return (int64_t)(uintptr_t)db;
}

/* Used in tests to construct fixture SQLite DBs cleanly. */
int64_t hq_sql_open_rw(const uint8_t *path_ptr, size_t path_len) {
    if (!load_sqlite() || !path_ptr || path_len == 0) return 0;
    char *path = dup_cstr(path_ptr, path_len);
    if (!path) return 0;
    sqlite3 *db = NULL;
    int rc = g_sql.open_v2(path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL);
    free(path);
    if (rc != SQLITE_OK || !db) {
        if (db) g_sql.close_v2(db);
        return 0;
    }
    g_sql.busy_timeout(db, 1000);
    return (int64_t)(uintptr_t)db;
}

int32_t hq_sql_exec(int64_t db_handle, const uint8_t *sql_ptr, size_t sql_len) {
    if (!db_handle || !sql_ptr || !g_sql.ok) return -1;
    char *sql = dup_cstr(sql_ptr, sql_len);
    if (!sql) return -1;
    int rc = g_sql.exec((sqlite3 *)(uintptr_t)db_handle, sql, NULL, NULL, NULL);
    free(sql);
    return rc == SQLITE_OK ? 0 : -1;
}

void hq_sql_close(int64_t db_handle) {
    if (!db_handle || !g_sql.ok) return;
    g_sql.close_v2((sqlite3 *)(uintptr_t)db_handle);
}

int64_t hq_sql_prepare(int64_t db_handle, const uint8_t *sql_ptr, size_t sql_len) {
    if (!db_handle || !sql_ptr || !g_sql.ok) return 0;
    sqlite3_stmt *stmt = NULL;
    int rc = g_sql.prepare_v2((sqlite3 *)(uintptr_t)db_handle, (const char *)sql_ptr, (int)sql_len, &stmt, NULL);
    if (rc != SQLITE_OK || !stmt) {
        if (stmt) g_sql.finalize(stmt);
        return 0;
    }
    return (int64_t)(uintptr_t)stmt;
}

int32_t hq_sql_bind_text(int64_t stmt_handle, int32_t idx, const uint8_t *val_ptr, size_t val_len) {
    if (!stmt_handle || !g_sql.ok) return -1;
    const char *p = val_ptr ? (const char *)val_ptr : "";
    return g_sql.bind_text((sqlite3_stmt *)(uintptr_t)stmt_handle, idx, p, (int)val_len, SQLITE_TRANSIENT) == SQLITE_OK ? 0 : -1;
}

int32_t hq_sql_bind_i64(int64_t stmt_handle, int32_t idx, int64_t val) {
    if (!stmt_handle || !g_sql.ok) return -1;
    return g_sql.bind_int64((sqlite3_stmt *)(uintptr_t)stmt_handle, idx, val) == SQLITE_OK ? 0 : -1;
}

int32_t hq_sql_step(int64_t stmt_handle) {
    if (!stmt_handle || !g_sql.ok) return -1;
    int rc = g_sql.step((sqlite3_stmt *)(uintptr_t)stmt_handle);
    if (rc == SQLITE_ROW) return 1;
    if (rc == SQLITE_DONE) return 0;
    return -1;
}

int32_t hq_sql_reset(int64_t stmt_handle) {
    if (!stmt_handle || !g_sql.ok) return -1;
    sqlite3_stmt *s = (sqlite3_stmt *)(uintptr_t)stmt_handle;
    int r1 = g_sql.reset(s);
    int r2 = g_sql.clear_bindings(s);
    return (r1 == SQLITE_OK && r2 == SQLITE_OK) ? 0 : -1;
}

int32_t hq_sql_col_is_null(int64_t stmt_handle, int32_t col) {
    if (!stmt_handle || !g_sql.ok) return 1;
    return g_sql.column_type((sqlite3_stmt *)(uintptr_t)stmt_handle, col) == SQLITE_NULL ? 1 : 0;
}

int64_t hq_sql_col_i64(int64_t stmt_handle, int32_t col) {
    if (!stmt_handle || !g_sql.ok) return 0;
    return g_sql.column_int64((sqlite3_stmt *)(uintptr_t)stmt_handle, col);
}

int64_t hq_sql_col_text(int64_t stmt_handle, int32_t col, uint8_t *out_ptr, size_t out_cap) {
    if (!stmt_handle || !g_sql.ok) return -1;
    sqlite3_stmt *s = (sqlite3_stmt *)(uintptr_t)stmt_handle;
    if (g_sql.column_type(s, col) == SQLITE_NULL) return -1;
    const unsigned char *txt = g_sql.column_text(s, col);
    int n = g_sql.column_bytes(s, col);
    if (!txt || n <= 0) return 0;
    if (out_ptr && (size_t)n <= out_cap) {
        memcpy(out_ptr, txt, (size_t)n);
    }
    return (int64_t)n;
}

void hq_sql_finalize(int64_t stmt_handle) {
    if (!stmt_handle || !g_sql.ok) return;
    g_sql.finalize((sqlite3_stmt *)(uintptr_t)stmt_handle);
}

/* ---- OS helpers ---- */

int64_t hq_current_pid(void) {
#ifdef _WIN32
    return (int64_t)GetCurrentProcessId();
#else
    return (int64_t)getpid();
#endif
}

int32_t hq_pid_alive(int64_t pid) {
    if (pid <= 0) return 0;
#ifdef _WIN32
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
    if (!h) {
        DWORD err = GetLastError();
        return err == ERROR_ACCESS_DENIED ? 1 : 0;
    }
    DWORD code = 0;
    BOOL ok = GetExitCodeProcess(h, &code);
    CloseHandle(h);
    return (ok && code == STILL_ACTIVE) ? 1 : 0;
#else
    if (kill((pid_t)pid, 0) == 0) return 1;
    return errno == EPERM ? 1 : 0;
#endif
}

int64_t hq_file_mtime_ms(const uint8_t *path_ptr, size_t path_len) {
    if (!path_ptr || path_len == 0) return -1;
    char *path = dup_cstr(path_ptr, path_len);
    if (!path) return -1;
#ifdef _WIN32
    WIN32_FILE_ATTRIBUTE_DATA data;
    BOOL ok = GetFileAttributesExA(path, GetFileExInfoStandard, &data);
    free(path);
    if (!ok) return -1;
    uint64_t ft = ((uint64_t)data.ftLastWriteTime.dwHighDateTime << 32) | (uint64_t)data.ftLastWriteTime.dwLowDateTime;
    uint64_t ms = ft / 10000ULL;
    if (ms < 11644473600000ULL) return 0;
    return (int64_t)(ms - 11644473600000ULL);
#else
    struct stat st;
    int rc = stat(path, &st);
    free(path);
    if (rc != 0) return -1;
#ifdef __APPLE__
    return (int64_t)st.st_mtimespec.tv_sec * 1000LL + (int64_t)(st.st_mtimespec.tv_nsec / 1000000LL);
#else
    return (int64_t)st.st_mtim.tv_sec * 1000LL + (int64_t)(st.st_mtim.tv_nsec / 1000000LL);
#endif
#endif
}

/* Atomically create lock file (O_CREAT|O_EXCL). Returns: 1=acquired, 0=exists, -1=other error. */
int32_t hq_create_lock_excl(const uint8_t *path_ptr, size_t path_len, const uint8_t *body_ptr, size_t body_len) {
    if (!path_ptr || path_len == 0) return -1;
    char *path = dup_cstr(path_ptr, path_len);
    if (!path) return -1;
#ifdef _WIN32
    HANDLE h = CreateFileA(path, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_DELETE, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    DWORD err = GetLastError();
    free(path);
    if (h == INVALID_HANDLE_VALUE) {
        return err == ERROR_FILE_EXISTS ? 0 : -1;
    }
    if (body_ptr && body_len > 0) {
        DWORD written = 0;
        WriteFile(h, body_ptr, (DWORD)body_len, &written, NULL);
    }
    CloseHandle(h);
    return 1;
#else
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0644);
    int err = errno;
    free(path);
    if (fd < 0) {
        return err == EEXIST ? 0 : -1;
    }
    if (body_ptr && body_len > 0) {
        ssize_t _w = write(fd, body_ptr, body_len);
        (void)_w;
    }
    close(fd);
    return 1;
#endif
}

int32_t hq_stdin_is_tty(void) {
#ifdef _WIN32
    return _isatty(_fileno(stdin)) ? 1 : 0;
#else
    return isatty(STDIN_FILENO) ? 1 : 0;
#endif
}

int64_t hq_hostname(uint8_t *out_ptr, size_t out_cap) {
    char buf[256];
    memset(buf, 0, sizeof(buf));
#ifdef _WIN32
    DWORD len = (DWORD)(sizeof(buf) - 1);
    if (!GetComputerNameA(buf, &len)) return 0;
#else
    if (gethostname(buf, sizeof(buf) - 1) != 0) return 0;
    size_t len = strlen(buf);
#endif
    if (out_ptr && (size_t)len <= out_cap) {
        memcpy(out_ptr, buf, (size_t)len);
    }
    return (int64_t)len;
}
