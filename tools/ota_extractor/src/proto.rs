// SPDX-FileCopyrightText: spike0en
// SPDX-License-Identifier: Apache-2.0
//
// Protobuf definitions matching proto/update_metadata.proto (AOSP system/update_engine)
// plus ZSTD = 14. Kept checked-in so CI builds never require an external `protoc` binary.

#![allow(dead_code)]

#[derive(Clone, Copy, PartialEq, Eq, Hash, ::prost::Message)]
pub struct Extent {
    #[prost(uint64, optional, tag = "1")]
    pub start_block: Option<u64>,
    #[prost(uint64, optional, tag = "2")]
    pub num_blocks: Option<u64>,
}

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct Signatures {
    #[prost(message, repeated, tag = "1")]
    pub signatures: Vec<signatures::Signature>,
}

pub mod signatures {
    #[derive(Clone, PartialEq, Eq, Hash, ::prost::Message)]
    pub struct Signature {
        #[deprecated]
        #[prost(uint32, optional, tag = "1")]
        pub version: Option<u32>,
        #[prost(bytes = "vec", optional, tag = "2")]
        pub data: Option<Vec<u8>>,
        #[prost(fixed32, optional, tag = "3")]
        pub unpadded_signature_size: Option<u32>,
    }
}

#[derive(Clone, PartialEq, Eq, Hash, ::prost::Message)]
pub struct PartitionInfo {
    #[prost(uint64, optional, tag = "1")]
    pub size: Option<u64>,
    #[prost(bytes = "vec", optional, tag = "2")]
    pub hash: Option<Vec<u8>>,
}

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct InstallOperation {
    #[prost(enumeration = "install_operation::Type", required, tag = "1")]
    pub r#type: i32,
    #[prost(uint64, optional, tag = "2")]
    pub data_offset: Option<u64>,
    #[prost(uint64, optional, tag = "3")]
    pub data_length: Option<u64>,
    #[prost(message, repeated, tag = "4")]
    pub src_extents: Vec<Extent>,
    #[prost(uint64, optional, tag = "5")]
    pub src_length: Option<u64>,
    #[prost(message, repeated, tag = "6")]
    pub dst_extents: Vec<Extent>,
    #[prost(uint64, optional, tag = "7")]
    pub dst_length: Option<u64>,
    #[prost(bytes = "vec", optional, tag = "8")]
    pub data_sha256_hash: Option<Vec<u8>>,
    #[prost(bytes = "vec", optional, tag = "9")]
    pub src_sha256_hash: Option<Vec<u8>>,
}

pub mod install_operation {
    #[allow(clippy::enum_variant_names)]
    #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, ::prost::Enumeration)]
    #[repr(i32)]
    pub enum Type {
        Replace = 0,
        ReplaceBz = 1,
        Move = 2,
        Bsdiff = 3,
        SourceCopy = 4,
        SourceBsdiff = 5,
        Zero = 6,
        Discard = 7,
        ReplaceXz = 8,
        Puffdiff = 9,
        BrotliBsdiff = 10,
        Zucchini = 11,
        Lz4diffBsdiff = 12,
        Lz4diffPuffdiff = 13,
        Zstd = 14,
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, ::prost::Message)]
pub struct CowMergeOperation {
    #[prost(enumeration = "cow_merge_operation::Type", optional, tag = "1")]
    pub r#type: Option<i32>,
    #[prost(message, optional, tag = "2")]
    pub src_extent: Option<Extent>,
    #[prost(message, optional, tag = "3")]
    pub dst_extent: Option<Extent>,
    #[prost(uint32, optional, tag = "4")]
    pub src_offset: Option<u32>,
}

pub mod cow_merge_operation {
    #[allow(clippy::enum_variant_names)]
    #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, ::prost::Enumeration)]
    #[repr(i32)]
    pub enum Type {
        CowCopy = 0,
        CowXor = 1,
        CowReplace = 2,
    }
}

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct PartitionUpdate {
    #[prost(string, required, tag = "1")]
    pub partition_name: String,
    #[prost(bool, optional, tag = "2")]
    pub run_postinstall: Option<bool>,
    #[prost(string, optional, tag = "3")]
    pub postinstall_path: Option<String>,
    #[prost(string, optional, tag = "4")]
    pub filesystem_type: Option<String>,
    #[prost(message, repeated, tag = "5")]
    pub new_partition_signature: Vec<signatures::Signature>,
    #[prost(message, optional, tag = "6")]
    pub old_partition_info: Option<PartitionInfo>,
    #[prost(message, optional, tag = "7")]
    pub new_partition_info: Option<PartitionInfo>,
    #[prost(message, repeated, tag = "8")]
    pub operations: Vec<InstallOperation>,
    #[prost(bool, optional, tag = "9")]
    pub postinstall_optional: Option<bool>,
    #[prost(message, optional, tag = "10")]
    pub hash_tree_data_extent: Option<Extent>,
    #[prost(message, optional, tag = "11")]
    pub hash_tree_extent: Option<Extent>,
    #[prost(string, optional, tag = "12")]
    pub hash_tree_algorithm: Option<String>,
    #[prost(bytes = "vec", optional, tag = "13")]
    pub hash_tree_salt: Option<Vec<u8>>,
    #[prost(message, optional, tag = "14")]
    pub fec_data_extent: Option<Extent>,
    #[prost(message, optional, tag = "15")]
    pub fec_extent: Option<Extent>,
    #[prost(uint32, optional, tag = "16", default = "2")]
    pub fec_roots: Option<u32>,
    #[prost(string, optional, tag = "17")]
    pub version: Option<String>,
    #[prost(message, repeated, tag = "18")]
    pub merge_operations: Vec<CowMergeOperation>,
    #[prost(uint64, optional, tag = "19")]
    pub estimate_cow_size: Option<u64>,
    #[prost(uint64, optional, tag = "20")]
    pub estimate_op_count_max: Option<u64>,
}

#[derive(Clone, PartialEq, Eq, Hash, ::prost::Message)]
pub struct DynamicPartitionGroup {
    #[prost(string, required, tag = "1")]
    pub name: String,
    #[prost(uint64, optional, tag = "2")]
    pub size: Option<u64>,
    #[prost(string, repeated, tag = "3")]
    pub partition_names: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, ::prost::Message)]
pub struct VabcFeatureSet {
    #[prost(bool, optional, tag = "1")]
    pub threaded: Option<bool>,
    #[prost(bool, optional, tag = "2")]
    pub batch_writes: Option<bool>,
}

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct DynamicPartitionMetadata {
    #[prost(message, repeated, tag = "1")]
    pub groups: Vec<DynamicPartitionGroup>,
    #[prost(bool, optional, tag = "2")]
    pub snapshot_enabled: Option<bool>,
    #[prost(bool, optional, tag = "3")]
    pub vabc_enabled: Option<bool>,
    #[prost(string, optional, tag = "4")]
    pub vabc_compression_param: Option<String>,
    #[prost(uint32, optional, tag = "5")]
    pub cow_version: Option<u32>,
    #[prost(message, optional, tag = "6")]
    pub vabc_feature_set: Option<VabcFeatureSet>,
    #[prost(uint64, optional, tag = "7")]
    pub compression_factor: Option<u64>,
}

#[derive(Clone, PartialEq, Eq, Hash, ::prost::Message)]
pub struct ApexInfo {
    #[prost(string, optional, tag = "1")]
    pub package_name: Option<String>,
    #[prost(int64, optional, tag = "2")]
    pub version: Option<i64>,
    #[prost(bool, optional, tag = "3")]
    pub is_compressed: Option<bool>,
    #[prost(int64, optional, tag = "4")]
    pub decompressed_size: Option<i64>,
}

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct DeltaArchiveManifest {
    #[prost(uint32, optional, tag = "3", default = "4096")]
    pub block_size: Option<u32>,
    #[prost(uint64, optional, tag = "4")]
    pub signatures_offset: Option<u64>,
    #[prost(uint64, optional, tag = "5")]
    pub signatures_size: Option<u64>,
    #[prost(uint32, optional, tag = "12", default = "0")]
    pub minor_version: Option<u32>,
    #[prost(message, repeated, tag = "13")]
    pub partitions: Vec<PartitionUpdate>,
    #[prost(int64, optional, tag = "14")]
    pub max_timestamp: Option<i64>,
    #[prost(message, optional, tag = "15")]
    pub dynamic_partition_metadata: Option<DynamicPartitionMetadata>,
    #[prost(bool, optional, tag = "16")]
    pub partial_update: Option<bool>,
    #[prost(message, repeated, tag = "17")]
    pub apex_info: Vec<ApexInfo>,
    #[prost(string, optional, tag = "18")]
    pub security_patch_level: Option<String>,
}
