const oracleodbc = require('odbc');
const { oracleTanaConfig, oracleEMConfig } = require('../config.js');
const { decryptPassword } = require("./decrypt-password.js");
const decTanaPasswd = decryptPassword(oracleTanaConfig.PASSWORD);
const decEMPasswd = decryptPassword(oracleEMConfig.PASSWORD);

// Oracle ODBC 接続情報
exports.TANAHOST = oracleTanaConfig.HOST;
exports.EMHOST = oracleEMConfig.HOST;
exports.PORT = 1521;
const connectionTanaString = `DSN=${oracleTanaConfig.DSN};UID=${oracleTanaConfig.USER};PWD=${decTanaPasswd};`;
const connectionEMString = `DSN=${oracleEMConfig.DSN};UID=${oracleEMConfig.USER};PWD=${decEMPasswd};`;

// [Oracle] タナコン在庫一覧取得
const getTLOCStock = async () => {
    let connection;
    try {
        connection = await oracleodbc.connect(connectionTanaString);
        const sql = "select ITEM_CODE as HMCD, sum(STCK_QTY) as STORE from TLOC_STCK " +  
            "group by ITEM_CODE order by ITEM_CODE";
        const results = await connection.query(sql);
        return JSON.parse(JSON.stringify(results));
    } catch (err) {
        console.log("エラーが発生しました:", err.message);
        throw err; // 再スロー
    } finally {
        connection?.close(); // リソースを解放
    }
};
exports.getTLOCStock = getTLOCStock;

const setTLOCStock = (kd8440orkd8450, tioitem) => {
    for (mccd of kd8440orkd8450) {
        for (row of mccd[1]) {
            let idx = 0;
            // 在庫情報を付与
            idx = tioitem.findIndex(t => t.HMCD === row.HMCD);
            if (idx < 0) {
                row.STORE = 0;
            } else {
                row.STORE = tioitem[idx].STORE === null ? 0 : tioitem[idx].STORE; // タナコンサーバーから直接取得
            }
        }
    }
    return kd8440orkd8450;
}
exports.setTLOCStock = setTLOCStock;

// [Oracle] EM手配ステータス上書き（return ODRNO, ODRSTS)
const setD410Status = async (kd8450, ymds) => {
    let connection;
    try {
        connection = await oracleodbc.connect(connectionEMString);

        // 品番IN句の作成
        const inClause = kd8450
            .flatMap(item => item[1])
            .map(item => `'${item.HMCD.replace(/'/g, "''")}'`)
            .join(',');
        // console.log(`HMCD IN (${inClause})`);

        // EM手配データの取得
        const sql = "select HMCD, to_char(EDDT,'YYYY-MM-DD') as EDDT, sum(ODRQTY) as ODRQTY, sum(JIQTY) as JIQTY, min(ODRSTS) as ODRSTS "
            + "from D0410 "
            + `where HMCD in (${inClause}) `
            + `and EDDT between '${ymds[0]}' and '${ymds[9]}' `
            + "and ODCD like '6060%' "
            + "and KTCD like 'MP%' "
            + "group by HMCD, EDDT "
            + "having (min(ODRSTS) in ('3','4','9')) or (min(ODRSTS) = '2' and sum(JIQTY) > 0)";
        const results = await connection.query(sql);

        // 手配一覧のPivotデータにEMのステータスを上書きする
        for (mccd of kd8450) {
            for (row of mccd[1]) {
                for (let i = 0; i < 10; i++) {
                    if (row[`STS${i}`] != "4") continue;
                    let idx = results.findIndex(t => t.HMCD === row.HMCD && t.EDDT === ymds[i]);
                    if (idx >= 0) {
                        if (results[idx]["ODRSTS"] == "3") {
                            row[`STS${i}`] = "5";
                            row[`D${i}`] = results[idx].ODRQTY;
                            row[`D${i}Z`] = results[idx].JIQTY;
                        } else if (results[idx]["ODRSTS"] == "4") {
                            row[`STS${i}`] = "6";
                        } else if (results[idx]["ODRSTS"] == "9") {
                            row[`STS${i}`] = "7";
                        }
                    }
                }
            }
        }
        return;
    } catch (err) {
        console.log("エラーが発生しました:", err.message);
        throw err; // 再スロー
    } finally {
        connection?.close(); // リソースを解放
    }
};
exports.setD410Status = setD410Status;

// [Oracle] EM受注情報データ取得（JSONに変換し返却）
const getOrderData = async (kohmcd) => {
    let connection;
    try {
        connection = await oracleodbc.connect(connectionEMString);
        const sql = `
        WITH
        -- ① 子品番から親品番を取得
        PARENT_HMCD AS (
            SELECT DISTINCT OYAHMCD FROM V_BOM_LEAF_PARENT WHERE KOHMCD = ?
            UNION ALL
            SELECT ? AS OYAHMCD FROM DUAL WHERE NOT EXISTS
                (SELECT 1 FROM V_BOM_LEAF_PARENT WHERE KOHMCD = ?)
        ),
        -- ② 内示・確定・出荷を取得
        QTY_DATA AS (
            -- 内示
            select p.OYAHMCD, d.TKCD, 'NAIJI' AS KBN, d.JUDT, d.JUQTY
            from D0030 d inner join PARENT_HMCD p ON d.HMCD = p.OYAHMCD
            WHERE d.JUDT >= trunc(SYSDATE) - 14
            and d.JUDT <  trunc(SYSDATE) + 31
            and not exists (select 0 from D0010 t where t.HMCD=d.HMCD and t.JUDT=d.JUDT)

            UNION ALL

            -- 確定
            select p.OYAHMCD, d.TKCD, 'KAKUTEI' AS KBN, d.JUDT, d.JUQTY
            from D0010 d INNER JOIN PARENT_HMCD p ON d.HMCD = p.OYAHMCD
            where d.JUDT >= TRUNC(SYSDATE) - 14
            and d.JUDT < TRUNC(SYSDATE) + 31

            UNION ALL

            -- 出荷
            select p.OYAHMCD, d.TKCD, 'SHUKKA' AS KBN, d.SPDT AS JUDT, d.SPQTY AS JUQTY
            from D0610 d INNER JOIN PARENT_HMCD p ON d.HMCD = p.OYAHMCD
            where d.JUDT >= TRUNC(SYSDATE) - 14
            and d.JUDT <  TRUNC(SYSDATE) + 31
        )
        -- ③ 親品番・得意先・日付別に集計
        SELECT
            Q.OYAHMCD,
            CAST(M5.HMNM AS NVARCHAR2(200)) AS HMNM,
            Q.TKCD,
            CAST(M2.TKRNM AS NVARCHAR2(200)) AS TKRNM,
            Q.KBN,
            TO_CHAR(TRUNC(Q.JUDT), 'YYYY-MM-DD') AS JUDT,
            SUM(Q.JUQTY) AS JUQTY
        FROM QTY_DATA Q
            LEFT JOIN M0500 M5 ON Q.OYAHMCD = M5.HMCD
            LEFT JOIN M0200 M2 ON Q.TKCD = M2.TKCD
        GROUP BY
            Q.OYAHMCD,
            M5.HMNM,
            Q.TKCD,
            M2.TKRNM,
            Q.KBN,
            TO_CHAR(TRUNC(Q.JUDT), 'YYYY-MM-DD')
        ORDER BY
            Q.OYAHMCD,
            Q.TKCD,
            CASE Q.KBN
                WHEN 'NAIJI'   THEN 1
                WHEN 'KAKUTEI' THEN 2
                WHEN 'SHUKKA'  THEN 3
            END,
            TO_CHAR(TRUNC(Q.JUDT), 'YYYY-MM-DD')
        `;
        // Oracleから取得
        const results = await connection.query(sql, [kohmcd, kohmcd, kohmcd]);

        // 受注情報用JSONに変換
        const orderData = createOrderData(results)

        return orderData;
    } catch (err) {
        console.log("エラーが発生しました:", err.message);
        throw err; // 再スロー
    } finally {
        connection?.close(); // リソースを解放
    }
}
exports.getOrderData = getOrderData;

function createOrderData(rows) {
    const map = new Map();
    for (const row of rows) {
        const key = JSON.stringify([row.OYAHMCD, row.TKCD]);
        if (!map.has(key)) {
            map.set(key, {
                HMCD: row.OYAHMCD,
                HMNM: row.HMNM,
                TKCD: row.TKCD,
                TKRNM: row.TKRNM,

                NAIJI: {},
                KAKUTEI: {},
                SHUKKA: {}
            });
        }
        const item = map.get(key);
        if (["NAIJI", "KAKUTEI", "SHUKKA"].includes(row.KBN)) {
            item[row.KBN][row.JUDT] = row.JUQTY;
        }
    }
    return [...map.values()];
}

// 品目マスタ、品目手順マスタ取得
const getHMInfo = async (hmcd) => {
    let connection;
    try {
        connection = await oracleodbc.connect(connectionEMString);

        /* EM品目基本情報取得 */
        const sql1 = 
            "select " +
                "m50.HMCD, CAST(m50.HMNM AS NVARCHAR2(200)) AS HMNM, " +
                "m50.TKCD, CAST(m20.TKRNM AS NVARCHAR2(200)) AS TKRNM " +
            "from M0500 m50 " +
                "left join M0200 m20 on m20.TKCD=m50.TKCD " +
            "where m50.HMCD=?";
        const result1 = await connection.query(sql1, [hmcd]);


        /* EM品目手順マスタ取得 (親品番が複数件ある場合は、最近登録された一番新しいものを取得) */
        const sql2 =
            "with PARENT as ( " +
                "select OYAHMCD from M0520 where KOHMCD = ? " +
                "union all " +
                "select ? AS OYAHMCD from dual where not exists " +
                    "(select 1 from M0520 where KOHMCD = ?) " +
            ") " +
            "select a.HMCD, a.KTSEQ, " +
                "cast('[' || m41.KTNM || '] ' || m30.ODRNM AS NVARCHAR2(200)) AS EMPROCESS " +
                "from M0510 a " +
                    "inner join PARENT p on a.HMCD=p.OYAHMCD " +
                    "inner join m0410 m41 on m41.KTCD=a.KTCD " +
                    "inner join m0300 m30 on m30.ODCD=a.ODCD " +
                "where a.valdtf = (select max(tmp.valdtf) from m0510 tmp where tmp.hmcd=a.HMCD) " +
                "order by a.HMCD, a.KTSEQ";
        const result2 = await connection.query(sql2, [hmcd, hmcd, hmcd]);        

        // Oracle結果をJSONに変換
        const emMap = new Map();
        result2.forEach(row => {
            if (!emMap.has(row.HMCD)) {
                emMap.set(row.HMCD, {
                    HMCD: row.HMCD,
                    EMPROCESS: []
                });
            }
            emMap.get(row.HMCD).EMPROCESS.push(row.EMPROCESS);
        });

        const selectData = {
            HMCD: result1[0]?.HMCD ?? "",
            HMNM: result1[0]?.HMNM ?? "",
            TKCD: result1[0]?.TKCD ?? "",
            TKRNM: result1[0]?.TKRNM ?? "",

            PROCESS: [
                "G-G:",
                "D-DS:",
                "EX-MT2:",
                "TN-4:",
                "MD-MDS:",
                "EX-MT2:"
            ],

            EMMASTERS: [...emMap.values()]
        };

        return selectData;

    } catch (err) {
        console.log("エラーが発生しました:", err.message);
        throw err; // 再スロー
    } finally {
        connection?.close(); // リソースを解放
    }
}
exports.getHMInfo = getHMInfo;
