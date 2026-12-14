import type { ElectrumMerkleProof, ElectrumTransaction } from '../../src/types/electrum';

export const BLOCK_500000 = {
  height: 500_000,
  header:
    '000000201929eb850a74427d0440cf6b518308837566cd6d0662790000000000000000001f6231ed3de07345b607ec2a39b2d01bec2fe10dfb7f516ba4958a42691c95316d0a385a459600185599fc5c',
  branchUnderCheckpoint975000: [
    '0000000000000000005c9959b3216f8640f94ec96edea69fe12ad7dee8b74e92',
    '49aa065262589f6464de0676e33716d7fadb593133574de3e7c1db3ff030c18b',
    '9fad09d7533b2bd4374accfa2deb6b907d3f7fe92cd60f2e6b1b077284378313',
    'd26171f45c1f06fe2da01f40f606ecc5cc7c4d1a63dddd3034e62f35366dd76c',
    '3795ffa35172e427c372a4dc9d0aafafe9001399a7223b24a95aa70424b7447c',
    'f918f088c13d4a5b6faf33f26193c7684eb0acc211fc8299e32b52b5ca0052ee',
    '0eae525a7e776f0c48402258d2e9a0d0e3d86d336af889669a0ec7b7e92e84cc',
    'c1afd5537e2d4cda629381104fcb91e239a7fcce761ce035b5320c9d0a37e7f5',
    'b0f9bced6d1ab9484516c7806e4683a66e8458c174d67e799e52a1a7182b2d40',
    'a307b6d94cff7253df18436d95a84851474f2ed6920683b248801bc3e9a42731',
    '2eed8457ebeefb57e9c1afdd2f4026a2c5323b3808f3934fb0baedd470b6cbf8',
    '6f0559f3c536352043dbc5663a455fc8c955628675e4d9bfc6882fad3fa915fc',
    '87fea27858ab172c32accfe89fd05f2497b70fafc19f898b166c7a752d69afaa',
    '6c46ddd315894b2fc1f4179f0b434d85a9820ce5e263efff2390fa7646dc92b1',
    'e8f816847aba96f8801e86db7d9b30685d9dea195b54c488d1144922c23381a0',
    'ce18b2108af9214783e4568e4e99a21d2491d4588dc64593d0d1a08f8b836453',
    '1f2ff76c08b944fa96bf87deb34db228c3550b63e958aa9b63746313f6f8cf68',
    '45e6f38ec2e6ed81de35205e2e631296a9914b7a83370058d4a7308890d1f0c9',
    'b8bff4851f28623974c47bdac67fad582f0206a8b5379e870754dd122d259b09',
    'f4ff795fcafcb5c2e44ce679a1fe2bd4e31eb9a29921b08af5ccb97cda4750d8',
  ],
};

export const BLOCK_975100 = {
  height: 975_100,
  header:
    '0000003acd20c376ad97a5dcfa14d8537c5cad45eb626858f36e00000000000000000000d3f456e0f4ab679716df58e162bfb4e379a113c05b7ac6f6363163704b8ecdfa36e9f06aace50117e97e5b01',
};

export const GENESIS_HEADER =
  '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c';

export function transactionInBlock500000(): ElectrumTransaction {
  return {
    txid: 'b8ba9eb64978b378e7b03e25d14062c10ea844a284d87552c808ab4f4365c958',
    hex: '02000000000101ce70f3f2f3270cf82ce803b5b00b33d0bcee7ca7b13a24e58d24f034210d581d010000001716001426c19325d076161537daca01fef1789f37ab85f0ffffffff02d99727150000000017a914ce16790e4f7bf96417f50a6bb7fa6ab27a583e6787cb8b0e00000000001976a914888483e1ed5c6298a2dfb3e98f2d8963575487c888ac02483045022100ec6ab291b6aab86366070eda0063fe3175e65bf9615820b5b8201a0977c36d1b0220679ab2356853222e7de3e4fbb1556a21c4cddea460a9bd9778720a43cd64788801210282fc04ff954d0f43f23fdb5eaeab5f7f2d8bf4b936dfca9234a68bf49e4a421f00000000',
    version: 2,
    locktime: 0,
    confirmations: 479_985,
    time: 1_513_622_125,
    blocktime: 1_513_622_125,
    vin: [
      { txid: '1d580d2134f0248de5243ab1a77ceebcd0330bb0b503e82cf80c27f3f2f370ce', vout: 1, sequence: 4_294_967_295 },
    ],
    vout: [
      {
        value: 3.54916313,
        n: 0,
        scriptPubKey: {
          asm: 'OP_HASH160 ce16790e4f7bf96417f50a6bb7fa6ab27a583e67 OP_EQUAL',
          hex: 'a914ce16790e4f7bf96417f50a6bb7fa6ab27a583e6787',
          type: 'scripthash',
          address: '3LUi3WA6sJgXxGooz1XdZU1JVkP2tZEvsL',
        },
      },
      {
        value: 0.00953291,
        n: 1,
        scriptPubKey: {
          asm: 'OP_DUP OP_HASH160 888483e1ed5c6298a2dfb3e98f2d8963575487c8 OP_EQUALVERIFY OP_CHECKSIG',
          hex: '76a914888483e1ed5c6298a2dfb3e98f2d8963575487c888ac',
          type: 'pubkeyhash',
          address: '1DSqeQSNhDWJCoo2CKsGhCMeaunccS42x6',
        },
      },
    ],
  };
}

export function parentOfTransactionInBlock500000(): ElectrumTransaction {
  return {
    txid: '1d580d2134f0248de5243ab1a77ceebcd0330bb0b503e82cf80c27f3f2f370ce',
    hex: '020000000001018e1438a36ab1ef03a3b69333a85c29eb96abd3b8ef9b4bda8048ed622d26263401000000171600144e751b2cb95a8f616b2b018a0c63f8307b818440ffffffff026c8d6f00000000001976a9144c8b552e31d37f8972ccd8e51d8584e1bf8f17e788ac2ab437150000000017a914389d9fe3bb47aaae137c2fc2824d2a7ff846692e8702483045022100a0722ef3eec4f7a92c7529c1833b226332f5222a702eaa72af51e173286ce97e0220054c951b0fd914c59921b40838a7f1e45ef7e8feb14b379ec62acb8b13f6e2d5012103629cb598677438625fc259d0fef20fe8fe748b69a405532d3c420bfc0885b58e00000000',
    version: 2,
    locktime: 0,
    time: 1_513_617_935,
    blocktime: 1_513_617_935,
    vin: [
      { txid: '3426262d62ed4880da4b9befb8d3ab96eb295ca83393b6a303efb16aa338148e', vout: 1, sequence: 4_294_967_295 },
    ],
    vout: [
      {
        value: 0.073107,
        n: 0,
        scriptPubKey: {
          asm: 'OP_DUP OP_HASH160 4c8b552e31d37f8972ccd8e51d8584e1bf8f17e7 OP_EQUALVERIFY OP_CHECKSIG',
          hex: '76a9144c8b552e31d37f8972ccd8e51d8584e1bf8f17e788ac',
          type: 'pubkeyhash',
          address: '17yjGb4oYv9MiUXEteqd1kNrHAWXuqqg1Z',
        },
      },
      {
        value: 3.55972138,
        n: 1,
        scriptPubKey: {
          asm: 'OP_HASH160 389d9fe3bb47aaae137c2fc2824d2a7ff846692e OP_EQUAL',
          hex: 'a914389d9fe3bb47aaae137c2fc2824d2a7ff846692e87',
          type: 'scripthash',
          address: '36rNbEV2yvhWxZzb61sYJ6pPcdqsQY4KrA',
        },
      },
    ],
  };
}

export const MERKLE_PROOF_IN_BLOCK_500000: ElectrumMerkleProof = {
  block_height: 500_000,
  pos: 5,
  merkle: [
    '677b67a894d2587c423976ed65131d5ea730d9bd164e7692beffc0441f40eebf',
    'a4accf0d07174595d061f1749e849b6875388913c9fdb1a04f882af5c13c87df',
    '95ea173761be2fb6fd3b5ff23c1866a3ddbeaaf5245f049a45fb5922a5169f48',
    '5c85ad415712389a75c2a29cfb82d4793b7747bcb3e37090e67685d25cc8bbdf',
    'c8c85eda3df7d7c4bf105f3d0db8a4dbfcca798811ae903598cf093ff44d0575',
    'be2a2e75e200878839736a4e8242bbdac5ece9434335b3298af2922faca4040e',
    'f28ac132df10d4c5e02a648ea4b99832aebbc4e7999859771a10785b23f43ecb',
    '8620b2fd60bcf1ba0bbac2ccbd6b7e301870d335faa17e0e258b3ffc93b43ae6',
    '9141cff8144ecb7a804ce63c6a34ff1a75c741292fa8f99ebf6291565115cbd8',
    '377a893c2d5446106cc25840ba4e98c47a293a2a6586d8e0ed483d7fdacd38bd',
    'd9af63a572e83ecfdf88aa74c6640a444684acf048e6f7184c3cab8e39e9f593',
    '6fa2420ff6d2fa3a41c5a41ecdc76ef880a97d7083d2484bdf0b79dc8b667596',
  ],
};
